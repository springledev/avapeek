<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Http\Requests\StoreShareLinkRequest;
use App\Models\Child;
use App\Models\ChildUser;
use App\Models\Photo;
use App\Models\ShareLink;
use App\Policies\PhotoPolicy;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Response;
use Illuminate\Support\Facades\DB;

/**
 * Members-side management of view-only share links. The server only ever sees the token
 * hash, PEK wraps under the link key and the child-DEK-encrypted label.
 */
class ShareLinkController extends Controller
{
    /**
     * Every photo must be linked to the child, and the user must be allowed to remove it
     * from the child (owner/admin, or its uploader with upload permission), the same rule
     * as bulk removal. Any photo failing either check rejects the whole request.
     */
    public function store(StoreShareLinkRequest $request, Child $child, PhotoPolicy $policy): JsonResponse
    {
        $user = $request->user();
        $entries = collect($request->validated('photos'));
        $photoIds = $entries->pluck('photo_id')->map(fn ($id) => (int) $id);

        $photos = Photo::query()
            ->whereIn('id', $photoIds)
            ->whereExists(fn ($query) => $query->selectRaw('1')
                ->from('child_photo')
                ->whereColumn('child_photo.photo_id', 'photos.id')
                ->where('child_photo.child_id', $child->id))
            ->get(['id', 'uploaded_by']);

        if ($photos->count() !== $photoIds->count()) {
            return response()->json(['message' => 'One or more photos are not in this album.'], 422);
        }

        $memberships = $policy->membershipsFor($user);
        $forbidden = $photos->contains(fn (Photo $photo) => $policy
            ->administrableAmong($user->id, $photo->uploaded_by, [$child->id], $memberships)
            ->isEmpty());

        if ($forbidden) {
            return response()->json(['message' => 'You do not have permission to share one or more of these photos.'], 403);
        }

        $token = ShareLink::generateToken();
        $expiresInDays = $request->validated('expires_in_days');

        $link = DB::transaction(function () use ($request, $child, $user, $token, $expiresInDays, $entries): ShareLink {
            $link = ShareLink::create([
                'child_id' => $child->id,
                'created_by' => $user->id,
                'token_hash' => ShareLink::hashToken($token),
                'label_enc' => $request->validated('label_enc'),
                'iv_label' => $request->validated('iv_label'),
                'expires_at' => $expiresInDays !== null ? now()->addDays((int) $expiresInDays) : null,
            ]);

            foreach ($entries->chunk(100) as $chunk) {
                DB::table('share_link_photo')->insert($chunk->map(fn (array $entry) => [
                    'share_link_id' => $link->id,
                    'photo_id' => (int) $entry['photo_id'],
                    'encrypted_pek' => $entry['encrypted_pek'],
                    'iv_pek' => $entry['iv_pek'],
                ])->values()->all());
            }

            return $link;
        });

        $link->load('creator:id,display_name');
        $link->photo_count = $entries->count();

        return response()->json([
            'data' => $this->formatLink($link) + [
                // Returned once: only the hash is stored, so the link cannot be shown again.
                'token' => $token,
            ],
        ], 201);
    }

    /**
     * Active links of the child: owners and admins see every link, others only their own.
     */
    public function index(Request $request, Child $child): JsonResponse
    {
        $user = $request->user();

        $query = $child->shareLinks()
            ->active()
            ->with('creator:id,display_name')
            ->withCount(['photos as photo_count' => fn ($q) => $q->whereExists(fn ($sub) => $sub->selectRaw('1')
                ->from('child_photo')
                ->whereColumn('child_photo.photo_id', 'photos.id')
                ->whereColumn('child_photo.child_id', 'share_links.child_id'))])
            ->latest()
            ->orderByDesc('id');

        if (! $this->administers($user->id, $child->id)) {
            $query->where('created_by', $user->id);
        }

        return response()->json([
            'data' => $query->get()->map(fn (ShareLink $link) => $this->formatLink($link))->values(),
        ]);
    }

    /**
     * Revokes a link. Its creator or an owner/admin of the child may revoke it; for anyone
     * outside the child the link is indistinguishable from an unknown one.
     */
    public function destroy(Request $request, ShareLink $shareLink): Response|JsonResponse
    {
        $user = $request->user();

        $membership = ChildUser::where('child_id', $shareLink->child_id)->where('user_id', $user->id)->first();
        abort_if($membership === null, 404);

        $isCreator = $shareLink->created_by === $user->id;
        $isAdmin = in_array($membership->role, ['owner', 'admin'], true);

        if (! $isCreator && ! $isAdmin) {
            return response()->json(['message' => 'You do not have permission to revoke this link.'], 403);
        }

        if ($shareLink->revoked_at === null) {
            $shareLink->forceFill(['revoked_at' => now()])->save();
        }

        return response()->noContent();
    }

    private function administers(int $userId, int $childId): bool
    {
        return ChildUser::where('child_id', $childId)
            ->where('user_id', $userId)
            ->whereIn('role', ['owner', 'admin'])
            ->exists();
    }

    /**
     * @return array<string, mixed>
     */
    private function formatLink(ShareLink $link): array
    {
        return [
            'id' => $link->id,
            'label_enc' => $link->label_enc,
            'iv_label' => $link->iv_label,
            'photo_count' => (int) $link->photo_count,
            'view_count' => (int) $link->view_count,
            'expires_at' => $link->expires_at?->toISOString(),
            'created_at' => $link->created_at?->toISOString(),
            'created_by' => [
                'id' => $link->created_by,
                'display_name' => $link->creator?->display_name,
            ],
        ];
    }
}
