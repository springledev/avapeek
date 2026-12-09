<?php

namespace App\Providers;

use App\Contracts\InviteDeliveryServiceInterface;
use App\Contracts\RegistrationServiceInterface;
use App\Services\DefaultRegistrationService;
use App\Services\InviteDeliveryService;
use Illuminate\Cache\RateLimiting\Limit;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\RateLimiter;
use Illuminate\Support\ServiceProvider;

class AppServiceProvider extends ServiceProvider
{
    /**
     * Register any application services.
     */
    public function register(): void
    {
        $this->app->singleton(
            InviteDeliveryServiceInterface::class,
            InviteDeliveryService::class,
        );

        $this->app->singleton(
            RegistrationServiceInterface::class,
            DefaultRegistrationService::class,
        );
    }

    /**
     * Bootstrap any application services.
     */
    public function boot(): void
    {
        // A full page load is about 9 requests and a viewer step about 2, so 180 a minute
        // covers flicking through a photo a second with room to spare. Sensitive routes keep
        // the stricter limiters below on top of this one.
        RateLimiter::for('api', fn (Request $request) => Limit::perMinute(180)->by($request->user()?->id ?: $request->ip()));

        RateLimiter::for('auth', fn (Request $request) => Limit::perMinute(5)->by('login:'.$request->ip()));

        RateLimiter::for('prelogin', fn (Request $request) => Limit::perMinute(10)->by('prelogin:'.$request->ip()));

        RateLimiter::for('register', fn (Request $request) => Limit::perMinute(3)->by('register:'.$request->ip()));

        // Unauthenticated password recovery: per IP, and per account when an email is given,
        // so guessing recovery keys for one account is slow even from many addresses.
        RateLimiter::for('account-recovery', function (Request $request): array {
            $limits = [Limit::perMinute(5)->by('account-recovery:'.$request->ip())];
            $email = $request->input('email');

            if (is_string($email) && $email !== '') {
                $limits[] = Limit::perHour(10)->by('account-recovery-email:'.strtolower(trim($email)));
            }

            return $limits;
        });

        RateLimiter::for('mfa', fn (Request $request) => Limit::perMinute(10)->by('mfa:'.$request->ip()));

        RateLimiter::for('password-confirm', fn (Request $request) => Limit::perMinute(10)->by('password-confirm:'.($request->user()?->id ?: $request->ip())));

        RateLimiter::for('upload', fn (Request $request) => Limit::perMinute(30)->by($request->user()?->id ?: $request->ip()));

        RateLimiter::for('upload-intent', fn (Request $request) => Limit::perMinute(60)->by('upload-intent:'.($request->user()?->id ?: $request->ip())));

        RateLimiter::for('export', fn (Request $request) => Limit::perMinute(30)->by('export:'.($request->user()?->id ?: $request->ip())));

        RateLimiter::for('import', fn (Request $request) => Limit::perMinute(60)->by('import:'.($request->user()?->id ?: $request->ip())));

        RateLimiter::for('tags', fn (Request $request) => Limit::perMinute(30)->by('tags:'.($request->user()?->id ?: $request->ip())));

        RateLimiter::for('share-links', fn (Request $request) => Limit::perMinute(20)->by('share-links:'.($request->user()?->id ?: $request->ip())));

        // Unauthenticated share-link viewer: a page of thumbnails plus one call per opened photo.
        RateLimiter::for('share-public', fn (Request $request) => Limit::perMinute(60)->by('share-public:'.$request->ip()));

        RateLimiter::for('reset-links', fn (Request $request) => Limit::perHour(10)->by('reset-links:'.($request->user()?->id ?: $request->ip())));

        RateLimiter::for('invite', fn (Request $request) => Limit::perHour(10)->by($request->user()?->id ?: $request->ip()));
    }
}
