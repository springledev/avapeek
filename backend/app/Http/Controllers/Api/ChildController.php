<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Child;
use App\Models\ChildUser;
use App\Models\Photo;
use App\Models\User;
use App\Services\PasswordResetLinkService;
use App\Services\QuotaService;
use App\Services\StorageService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Gate;

class ChildController extends Controller
{
    public function __construct(
        protected QuotaService $quotaService,
        protected StorageService $storageService,
        protected PasswordResetLinkService $resetLinks,
    ) {}

    private const BASE64_PATTERN = '/^[A-Za-z0-9+\/]+={0,2}$/';

    private const IV_PATTERN = '/^[0-9a-f]{32}$/';

    public function index(Request $request): JsonResponse
    {
        $quota = $this->quotaService->getUsage();

        $children = $request->user()->children()
            ->withCount(['users as member_count', 'photos as photo_count'])
            ->get()
            ->map(function (Child $child) use ($quota) {
                return [
                    'id' => $child->id,
                    'slug' => $child->slug,
                    'name_enc' => $child->name_enc,
                    'iv_name' => $child->iv_name,
                    'birth_date_enc' => $child->birth_date_enc,
                    'iv_birth_date' => $child->iv_birth_date,
                    'avatar_color' => $child->avatar_color,
                    'member_count' => $child->member_count,
                    'photo_count' => $child->photo_count,
                    'role' => $child->pivot?->role,
                    'relationship' => $child->pivot?->relationship,
                    'can_upload' => $this->canUpload($child->pivot?->role, $child->pivot?->can_upload),
                    'storage_used' => $quota['used_bytes'],
                    'storage_limit_bytes' => $quota['limit_bytes'],
                    'storage_percentage' => $quota['percentage'],
                    'created_at' => $child->created_at?->toISOString(),
                ];
            });

        return response()->json(['data' => $children]);
    }

    public function store(Request $request): JsonResponse
    {
        $validated = $request->validate(self::encryptedDetailRules());

        $child = Child::create([
            'name_enc' => $validated['name_enc'],
            'iv_name' => $validated['iv_name'],
            'slug' => Child::generateUniqueSlug(),
            'birth_date_enc' => $validated['birth_date_enc'] ?? null,
            'iv_birth_date' => $validated['iv_birth_date'] ?? null,
            'created_by' => $request->user()->id,
        ]);

        $child->avatar_color = Child::paletteColorFor($child->id);
        $child->save();

        ChildUser::create([
            'child_id' => $child->id,
            'user_id' => $request->user()->id,
            'role' => 'owner',
            'relationship' => 'parent',
        ]);

        return response()->json(['data' => $this->formatChild($child, $request->user())], 201);
    }

    public function update(Request $request, Child $child): JsonResponse
    {
        Gate::authorize('update', $child);

        $validated = $request->validate(self::encryptedDetailRules());

        $child->update([
            'name_enc' => $validated['name_enc'],
            'iv_name' => $validated['iv_name'],
            'birth_date_enc' => $validated['birth_date_enc'] ?? null,
            'iv_birth_date' => $validated['iv_birth_date'] ?? null,
        ]);

        return response()->json(['data' => $this->formatChild($child, $request->user())]);
    }

    public function destroy(Request $request, Child $child): JsonResponse
    {
        Gate::authorize('delete', $child);

        $paths = [];

        DB::transaction(function () use ($child, &$paths) {
            $photoIds = $child->photos()->pluck('photos.id');

            // child_photo, encryption_keys, child_users and invites cascade on the child row.
            $child->delete();

            Photo::whereIn('id', $photoIds)
                ->whereDoesntHave('children')
                ->lockForUpdate()
                ->get()
                ->each(function (Photo $photo) use (&$paths) {
                    array_push($paths, $photo->original_path, $photo->thumbnail_path);

                    $this->quotaService->removeUsage((int) $photo->stored_bytes);

                    $photo->delete();
                });
        });

        if ($paths !== []) {
            $this->storageService->deleteMultiple($paths);
        }

        return response()->json(null, 204);
    }

    public function show(Request $request, Child $child): JsonResponse
    {
        $currentUser = $request->user();
        $userPivot = $currentUser->children()
            ->where('child_id', $child->id)
            ->first()?->pivot;
        $userRole = $userPivot?->role;

        $child->loadCount('photos');

        $members = collect();

        if (in_array($userRole, ['owner', 'admin'], true)) {
            $child->load([
                'users' => function ($query) {
                    $query->select('users.id', 'email', 'display_name', 'role', 'relationship', 'encrypted_private_key');
                },
            ]);

            $keyedUserIds = array_flip(
                $child->encryptionKeys()->pluck('user_id')->map(fn ($id): int => (int) $id)->all()
            );

            $resetLinkExpiries = $userRole === 'owner'
                ? $this->resetLinks->activeExpiries($child->users->pluck('email')->all())
                : collect();

            $members = $child->users->map(function ($user) use ($keyedUserIds, $userRole, $resetLinkExpiries) {
                $hasKey = isset($keyedUserIds[$user->id]);

                $member = [
                    'id' => $user->id,
                    'display_name' => $user->display_name,
                    'role' => $user->pivot->role,
                    'relationship' => $user->pivot->relationship,
                    'can_upload' => $this->canUpload($user->pivot->role, $user->pivot->can_upload),
                    'joined_at' => $user->pivot->joined_at,
                    'last_active' => $user->last_active_at?->toISOString(),
                    'has_key' => $hasKey,
                    'awaiting_key' => ! $hasKey && $user->encrypted_private_key !== null,
                ];

                if ($userRole === 'owner') {
                    $member['reset_link_expires_at'] = $resetLinkExpiries->get($user->email)?->toISOString();
                }

                return $member;
            });
        }

        $quota = $this->quotaService->getUsage();

        return response()->json([
            'data' => [
                'id' => $child->id,
                'slug' => $child->slug,
                'name_enc' => $child->name_enc,
                'iv_name' => $child->iv_name,
                'birth_date_enc' => $child->birth_date_enc,
                'iv_birth_date' => $child->iv_birth_date,
                'avatar_color' => $child->avatar_color,
                'created_by' => $child->created_by,
                'photo_count' => $child->photos_count,
                'storage_used' => $quota['used_bytes'],
                'storage_limit_bytes' => $quota['limit_bytes'],
                'storage_percentage' => $quota['percentage'],
                'members' => $members,
                'role' => $userRole,
                'can_upload' => $this->canUpload($userRole, $userPivot?->can_upload),
                'created_at' => $child->created_at?->toISOString(),
            ],
        ]);
    }

    /**
     * @return array<string, mixed>
     */
    private function formatChild(Child $child, User $user): array
    {
        $pivot = $user->children()->where('children.id', $child->id)->first()?->pivot;
        $quota = $this->quotaService->getUsage();

        return [
            'id' => $child->id,
            'slug' => $child->slug,
            'name_enc' => $child->name_enc,
            'iv_name' => $child->iv_name,
            'birth_date_enc' => $child->birth_date_enc,
            'iv_birth_date' => $child->iv_birth_date,
            'avatar_color' => $child->avatar_color,
            'member_count' => $child->users()->count(),
            'photo_count' => $child->photos()->count(),
            'role' => $pivot?->role,
            'relationship' => $pivot?->relationship,
            'can_upload' => $this->canUpload($pivot?->role, $pivot?->can_upload),
            'storage_used' => $quota['used_bytes'],
            'storage_limit_bytes' => $quota['limit_bytes'],
            'storage_percentage' => $quota['percentage'],
            'created_at' => $child->created_at?->toISOString(),
        ];
    }

    /**
     * Owners and admins can always upload; members only when granted.
     */
    private function canUpload(?string $role, mixed $granted): bool
    {
        return in_array($role, ['owner', 'admin'], true) || (bool) $granted;
    }

    /**
     * Child name and date of birth arrive as client-side ciphertext (base64) with a hex IV.
     *
     * @return array<string, list<string>>
     */
    public static function encryptedDetailRules(): array
    {
        return [
            'name_enc' => ['required', 'string', 'max:1024', 'regex:'.self::BASE64_PATTERN],
            'iv_name' => ['required', 'string', 'regex:'.self::IV_PATTERN],
            'birth_date_enc' => ['nullable', 'string', 'max:512', 'regex:'.self::BASE64_PATTERN],
            'iv_birth_date' => ['nullable', 'required_with:birth_date_enc', 'string', 'regex:'.self::IV_PATTERN],
        ];
    }
}
