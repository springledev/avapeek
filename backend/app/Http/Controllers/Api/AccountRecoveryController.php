<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\EncryptionKey;
use App\Models\User;
use App\Services\Demo\DemoDataService;
use App\Services\PasswordProofService;
use App\Services\PasswordResetLinkService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Collection;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Hash;
use Illuminate\Validation\ValidationException;

/**
 * Getting back into an account after a forgotten password, without signing in.
 *
 * With a recovery key the client unwraps its private key, re-wraps every album key it
 * can open with a new password-derived KEK, and keeps its key pair. With an admin reset
 * link (see the `avapeek:password-reset` command) it gets a brand new key pair and all
 * old album keys are dropped, so family admins re-share them.
 */
class AccountRecoveryController extends Controller
{
    /**
     * Recovery verifiers are lowercase hex SHA-256 digests derived from the recovery key.
     */
    public const VERIFIER_REGEX = '/\A[0-9a-f]{64}\z/';

    private const VERIFIER_MISMATCH = 'That recovery key doesn\'t match this account.';

    private const KEYS_CHANGED = 'Your album keys changed while you were doing this. Try again.';

    private const INVALID_RESET_LINK = 'This reset link is invalid or has expired.';

    public function __construct(private PasswordProofService $passwordProofs) {}

    /**
     * Check a recovery key and hand back what the client needs to re-wrap its keys.
     *
     * `keys` holds one entry per album key the recovery key can open: recovery copies of
     * KEK-wrapped keys and keys shared to the public key. `missing_child_ids` lists albums
     * whose key has no recovery copy and will be lost.
     *
     * @throws ValidationException
     */
    public function start(Request $request): JsonResponse
    {
        $validated = $request->validate($this->verifierRules());

        $user = $this->verifiedUser($validated['email'], $validated['recovery_verifier']);

        $rows = $user->encryptionKeys()->orderBy('child_id')->orderBy('key_version')->get();

        $keys = $this->recoverableRows($rows)
            ->map(fn (EncryptionKey $key): array => [
                'child_id' => $key->child_id,
                'key_version' => $key->key_version,
                'wrapped_dek' => $key->wrap_type === EncryptionKey::WRAP_PUBLIC_KEY ? $key->encrypted_dek : $key->recovery_dek,
                'source' => $key->wrap_type === EncryptionKey::WRAP_PUBLIC_KEY ? 'shared' : 'recovery_copy',
            ])
            ->values()
            ->all();

        $missingChildIds = $rows
            ->filter(fn (EncryptionKey $key): bool => $key->wrap_type === EncryptionKey::WRAP_KEK && $key->recovery_dek === null)
            ->pluck('child_id')
            ->unique()
            ->values()
            ->all();

        return response()->json([
            'data' => [
                'public_key' => $user->public_key,
                'recovery_wrapped_private_key' => $user->recovery_wrapped_private_key,
                'keys' => $keys,
                'missing_child_ids' => $missingChildIds,
            ],
        ]);
    }

    /**
     * Set a new password with a recovery key, keeping the key pair.
     *
     * The submitted keys must be exactly the keys that are recoverable now, or nothing
     * changes. Keys without a recovery copy can't be opened any more and are dropped,
     * so they show up again in the album admins' pending-access list. Every session is
     * signed out; the client signs in normally afterwards, so MFA still applies.
     *
     * @throws ValidationException
     */
    public function complete(Request $request): JsonResponse
    {
        $validated = $request->validate([
            ...$this->verifierRules(),
            'master_key_salt' => ['required', 'string', 'max:64', 'regex:/^[a-f0-9]+$/i'],
            'auth_hash' => ['required', 'string', 'regex:'.PasswordProofService::AUTH_HASH_REGEX],
            'encrypted_private_key' => ['required', 'string', 'max:4000'],
            'encryption_keys' => ['present', 'array'],
            'encryption_keys.*.child_id' => ['required', 'integer'],
            'encryption_keys.*.key_version' => ['required', 'integer'],
            'encryption_keys.*.encrypted_dek' => ['required', 'string', 'max:2000'],
        ]);

        $user = $this->verifiedUser($validated['email'], $validated['recovery_verifier']);

        $submittedKeys = collect($validated['encryption_keys'])
            ->keyBy(fn (array $key): string => $key['child_id'].':'.$key['key_version']);

        if ($submittedKeys->count() !== count($validated['encryption_keys'])) {
            return response()->json(['message' => self::KEYS_CHANGED], 409);
        }

        $outcome = DB::transaction(function () use ($user, $validated, $submittedKeys): string {
            $lockedUser = User::whereKey($user->id)->lockForUpdate()->first();

            if ($lockedUser === null || $lockedUser->recovery_verifier_hash !== $user->recovery_verifier_hash) {
                return 'mismatch';
            }

            $rows = EncryptionKey::where('user_id', $lockedUser->id)->lockForUpdate()->get();

            $recoverableRows = $this->recoverableRows($rows)
                ->keyBy(fn (EncryptionKey $key): string => $key->child_id.':'.$key->key_version);

            if ($recoverableRows->keys()->sort()->values()->all() !== $submittedKeys->keys()->sort()->values()->all()) {
                return 'changed';
            }

            EncryptionKey::whereKey($rows->diff($recoverableRows)->modelKeys())->delete();

            foreach ($recoverableRows as $index => $key) {
                $key->encrypted_dek = $submittedKeys[$index]['encrypted_dek'];
                $key->wrap_type = EncryptionKey::WRAP_KEK;
                $key->save();
            }

            $lockedUser->password_hash = Hash::make($validated['auth_hash']);
            $lockedUser->master_key_salt = $validated['master_key_salt'];
            $lockedUser->encrypted_private_key = $validated['encrypted_private_key'];
            $lockedUser->save();

            $lockedUser->tokens()->delete();
            DB::table('password_reset_tokens')->where('email', $lockedUser->email)->delete();

            return 'done';
        });

        return match ($outcome) {
            'mismatch' => throw ValidationException::withMessages(['recovery_verifier' => [self::VERIFIER_MISMATCH]]),
            'changed' => response()->json(['message' => self::KEYS_CHANGED], 409),
            default => response()->json(['message' => 'Your password has been changed. Sign in with your new password.']),
        };
    }

    /**
     * Show whose account an admin reset link is for, before it is used.
     */
    public function previewReset(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'token' => ['required', 'string'],
        ]);

        $user = $this->resetLinkUser($validated['token']);

        if ($user === null) {
            return response()->json(['message' => self::INVALID_RESET_LINK], 404);
        }

        return response()->json([
            'data' => [
                'email' => $user->email,
                'display_name' => $user->display_name,
                'has_recovery_key' => $user->recovery_verifier_hash !== null,
            ],
        ]);
    }

    /**
     * Set a new password and a new key pair with an admin reset link.
     *
     * Nothing can open the old album keys any more, so they are all deleted and
     * `keys_reset_at` warns co-admins before they re-share. The recovery key belonged
     * to the old key pair and is cleared. Every session is signed out.
     */
    public function completeReset(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'token' => ['required', 'string'],
            'master_key_salt' => ['required', 'string', 'max:64', 'regex:/^[a-f0-9]+$/i'],
            'auth_hash' => ['required', 'string', 'regex:'.PasswordProofService::AUTH_HASH_REGEX],
            'public_key' => ['required', 'string', 'max:2000'],
            'encrypted_private_key' => ['required', 'string', 'max:4000'],
        ]);

        if ($this->resetLinkUser($validated['token']) === null) {
            return response()->json(['message' => self::INVALID_RESET_LINK], 404);
        }

        $completed = DB::transaction(function () use ($validated): bool {
            $tokenRow = DB::table('password_reset_tokens')
                ->where('token', hash('sha256', $validated['token']))
                ->lockForUpdate()
                ->first();

            if ($tokenRow === null || ! $this->resetTokenIsFresh($tokenRow)) {
                return false;
            }

            $user = User::where('email', $tokenRow->email)->lockForUpdate()->first();

            if ($user === null || DemoDataService::isDemoEmail($user->email)) {
                return false;
            }

            $user->password_hash = Hash::make($validated['auth_hash']);
            $user->master_key_salt = $validated['master_key_salt'];
            $user->public_key = $validated['public_key'];
            $user->encrypted_private_key = $validated['encrypted_private_key'];
            $user->recovery_verifier_hash = null;
            $user->recovery_wrapped_private_key = null;
            $user->recovery_key_created_at = null;
            $user->keys_reset_at = now();
            $user->save();

            EncryptionKey::where('user_id', $user->id)->delete();
            $user->tokens()->delete();
            DB::table('password_reset_tokens')->where('email', $tokenRow->email)->delete();

            return true;
        });

        if (! $completed) {
            return response()->json(['message' => self::INVALID_RESET_LINK], 404);
        }

        return response()->json(['message' => 'Your password has been reset. Sign in with your new password.']);
    }

    /**
     * @return array<string, array<int, string>>
     */
    private function verifierRules(): array
    {
        return [
            'email' => ['required', 'string', 'email', 'max:255'],
            'recovery_verifier' => ['required', 'string', 'regex:'.self::VERIFIER_REGEX],
        ];
    }

    /**
     * The account the recovery verifier unlocks.
     *
     * An unknown email, an account without a recovery key, a wrong key and a demo account
     * all get the same error, and one bcrypt check always runs so they take about as long.
     *
     * @throws ValidationException
     */
    private function verifiedUser(string $email, string $verifier): User
    {
        $user = User::where('email', $email)->first();
        $storedHash = $user?->recovery_verifier_hash;

        $verified = Hash::check($verifier, $storedHash ?? $this->passwordProofs->dummyHash());

        if ($user === null
            || $storedHash === null
            || ! $verified
            || $user->recovery_wrapped_private_key === null
            || DemoDataService::isDemoEmail($user->email)) {
            throw ValidationException::withMessages([
                'recovery_verifier' => [self::VERIFIER_MISMATCH],
            ]);
        }

        return $user;
    }

    /**
     * Album keys the private key can open: recovery copies of KEK-wrapped keys and
     * keys shared to the public key.
     *
     * @param  Collection<int, EncryptionKey>  $rows
     * @return Collection<int, EncryptionKey>
     */
    private function recoverableRows(Collection $rows): Collection
    {
        return $rows->filter(fn (EncryptionKey $key): bool => $key->wrap_type === EncryptionKey::WRAP_PUBLIC_KEY
            || ($key->wrap_type === EncryptionKey::WRAP_KEK && $key->recovery_dek !== null));
    }

    /**
     * The account a reset link is for, or null when the link is malformed, unknown or expired.
     */
    private function resetLinkUser(string $token): ?User
    {
        if (preg_match('/\A[A-Za-z0-9]{64}\z/', $token) !== 1) {
            return null;
        }

        $tokenRow = DB::table('password_reset_tokens')
            ->where('token', hash('sha256', $token))
            ->first();

        if ($tokenRow === null || ! $this->resetTokenIsFresh($tokenRow)) {
            return null;
        }

        $user = User::where('email', $tokenRow->email)->first();

        if ($user === null || DemoDataService::isDemoEmail($user->email)) {
            return null;
        }

        return $user;
    }

    private function resetTokenIsFresh(object $tokenRow): bool
    {
        return $tokenRow->created_at !== null
            && now()->subHours(PasswordResetLinkService::TTL_HOURS)->lessThan($tokenRow->created_at);
    }
}
