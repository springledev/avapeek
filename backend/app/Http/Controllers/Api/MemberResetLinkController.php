<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Child;
use App\Models\ChildUser;
use App\Models\User;
use App\Services\Demo\DemoDataService;
use App\Services\PasswordResetLinkService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

/**
 * Album owners create password reset links for members of their album.
 *
 * Using a link gives the member brand new keys, so their old album keys are dropped
 * everywhere. Owners can't be reset from here, so one owner can't wipe another owner's
 * albums; the server operator's artisan command covers that case.
 */
class MemberResetLinkController extends Controller
{
    public function __construct(private PasswordResetLinkService $resetLinks) {}

    /**
     * Create a reset link for a member, replacing any earlier link for them.
     *
     * Only the plain token is returned (once); the client builds the URL.
     * Nothing about the member changes until the link is used.
     */
    public function store(Request $request, Child $child, int $user): JsonResponse
    {
        $caller = $request->user();

        if ($user === $caller->id) {
            return response()->json(['message' => 'You can\'t create a reset link for yourself.'], 422);
        }

        $target = $this->memberOf($child, $user);

        if ($target === null) {
            return response()->json(['message' => 'User not found in this child'], 404);
        }

        if (DemoDataService::isDemoEmail($target->email)) {
            return response()->json(['message' => 'Demo accounts can\'t be reset.'], 422);
        }

        if (ChildUser::where('user_id', $target->id)->where('role', 'owner')->exists()) {
            return response()->json([
                'message' => 'Album owners can\'t be reset from here. They can use their recovery key, or whoever runs your Avapeek server can create a link.',
            ], 422);
        }

        $token = $this->resetLinks->issue($target, $caller);

        return response()->json([
            'data' => [
                'token' => $token,
                'expires_at' => $this->resetLinks->expiryFor(now())->toISOString(),
            ],
        ], 201);
    }

    /**
     * Cancel a member's reset link.
     */
    public function destroy(Child $child, int $user): JsonResponse
    {
        $target = $this->memberOf($child, $user);

        if ($target === null) {
            return response()->json(['message' => 'User not found in this child'], 404);
        }

        $this->resetLinks->revoke($target->email);

        return response()->json(null, 204);
    }

    private function memberOf(Child $child, int $userId): ?User
    {
        return $child->users()->where('users.id', $userId)->first();
    }
}
