<?php

namespace App\Services;

use App\Models\User;
use Carbon\CarbonInterface;
use Illuminate\Support\Carbon;
use Illuminate\Support\Collection;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;

/**
 * One-time links that let someone set a new password with brand new keys.
 *
 * Rows live in `password_reset_tokens` (one per email). Only a SHA-256 hash of the
 * token is stored; the plain token is shown once to whoever created the link.
 */
class PasswordResetLinkService
{
    /**
     * Links stop working this many hours after they were created.
     */
    public const TTL_HOURS = 24;

    /**
     * Create a link for the user, replacing any earlier one. Returns the plain token.
     */
    public function issue(User $user, ?User $createdBy = null): string
    {
        $token = Str::random(64);

        DB::table('password_reset_tokens')->updateOrInsert(
            ['email' => $user->email],
            [
                'token' => hash('sha256', $token),
                'created_by' => $createdBy?->id,
                'created_at' => now(),
            ],
        );

        return $token;
    }

    /**
     * Remove the user's link, if any.
     */
    public function revoke(string $email): void
    {
        DB::table('password_reset_tokens')->where('email', $email)->delete();
    }

    /**
     * When a link created now stops working.
     */
    public function expiryFor(CarbonInterface|string $createdAt): CarbonInterface
    {
        return Carbon::parse($createdAt)->addHours(self::TTL_HOURS);
    }

    /**
     * Expiry of the unexpired links for these emails, keyed by email.
     *
     * @param  array<int, string>  $emails
     * @return Collection<string, CarbonInterface>
     */
    public function activeExpiries(array $emails): Collection
    {
        if ($emails === []) {
            return collect();
        }

        return DB::table('password_reset_tokens')
            ->whereIn('email', $emails)
            ->where('created_at', '>', now()->subHours(self::TTL_HOURS))
            ->pluck('created_at', 'email')
            ->map(fn (string $createdAt): CarbonInterface => $this->expiryFor($createdAt));
    }
}
