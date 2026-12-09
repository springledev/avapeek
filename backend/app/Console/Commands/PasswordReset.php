<?php

namespace App\Console\Commands;

use App\Models\User;
use App\Services\Demo\DemoDataService;
use App\Services\PasswordResetLinkService;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\DB;

/**
 * Last-resort password reset for someone without a recovery key. Album owners make
 * links for their members in the app; this is the fallback for resetting an owner.
 *
 * Prints a one-time link for the operator to pass on out of band. Nothing about the
 * account changes until the link is used (except MFA with --clear-mfa); running the
 * command again replaces the link. Only a SHA-256 hash of the token is stored.
 */
class PasswordReset extends Command
{
    protected $signature = 'avapeek:password-reset
        {email : Email address of the account}
        {--clear-mfa : Also remove the authenticator app, passkeys and MFA recovery codes}';

    protected $description = 'Create a password reset link for an account (new encryption keys; albums must be re-shared)';

    public function handle(PasswordResetLinkService $resetLinks): int
    {
        $user = User::where('email', $this->argument('email'))->first();

        if ($user === null) {
            $this->error('No account uses that email address.');

            return self::FAILURE;
        }

        if (DemoDataService::isDemoEmail($user->email)) {
            $this->error('Demo accounts can\'t be reset.');

            return self::FAILURE;
        }

        $token = $resetLinks->issue($user);

        if ($this->option('clear-mfa')) {
            DB::transaction(function () use ($user): void {
                $user->totp_secret_encrypted = null;
                $user->totp_confirmed_at = null;
                $user->totp_last_timestep = null;
                $user->mfa_recovery_codes_hash = null;
                $user->save();

                $user->webauthnCredentials()->delete();
            });

            $this->info('Two-step sign-in was turned off for this account.');
        }

        if ($user->recovery_verifier_hash !== null) {
            $this->warn('This account has a recovery key; ask them to use \'Forgot password\' with it first.');
        }

        $baseUrl = rtrim((string) (config('app.frontend_url') ?: config('app.url')), '/');

        $this->line($baseUrl.'/reset-password#t='.$token);
        $this->newLine();
        $this->comment('Only send this to the account holder through a channel you trust. Their albums will need to be re-shared by a family admin; albums only they could see are lost unless they use their recovery key instead. Expires in 24 hours.');

        return self::SUCCESS;
    }
}
