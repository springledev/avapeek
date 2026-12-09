<?php

use App\Http\Controllers\Api\AccountRecoveryController;
use App\Http\Controllers\Api\AlbumImportController;
use App\Http\Controllers\Api\AuthController;
use App\Http\Controllers\Api\ChildController;
use App\Http\Controllers\Api\ChildExportController;
use App\Http\Controllers\Api\ChildMembershipController;
use App\Http\Controllers\Api\CommentController;
use App\Http\Controllers\Api\EncryptionKeysController;
use App\Http\Controllers\Api\InviteController;
use App\Http\Controllers\Api\MemberResetLinkController;
use App\Http\Controllers\Api\MemoryController;
use App\Http\Controllers\Api\MfaController;
use App\Http\Controllers\Api\PhotoBulkController;
use App\Http\Controllers\Api\PhotoController;
use App\Http\Controllers\Api\PublicShareController;
use App\Http\Controllers\Api\PushController;
use App\Http\Controllers\Api\QuotaController;
use App\Http\Controllers\Api\ShareLinkController;
use App\Http\Controllers\Api\StorageInfoController;
use App\Http\Controllers\Api\TagController;
use Illuminate\Support\Facades\Route;

// Authentication routes (no auth required)
Route::post('/auth/register', [AuthController::class, 'register'])->middleware('throttle:register');
Route::post('/auth/prelogin', [AuthController::class, 'prelogin'])->middleware('throttle:prelogin');
Route::post('/auth/login', [AuthController::class, 'login'])->middleware('throttle:auth');
Route::get('/auth/registration-mode', [AuthController::class, 'registrationMode']);

// Password recovery (no auth required): recovery key, or an admin reset link
Route::middleware('throttle:account-recovery')->group(function () {
    Route::post('/auth/recovery/start', [AccountRecoveryController::class, 'start']);
    Route::post('/auth/recovery/complete', [AccountRecoveryController::class, 'complete']);
    Route::post('/auth/password-reset/preview', [AccountRecoveryController::class, 'previewReset']);
    Route::post('/auth/password-reset/complete', [AccountRecoveryController::class, 'completeReset']);
});

// MFA challenge routes (no auth required, bound to mfa_token)
Route::post('/auth/mfa/challenge', [MfaController::class, 'challenge'])->middleware('throttle:mfa');
Route::post('/auth/mfa/passkey/options', [MfaController::class, 'passkeyOptions'])->middleware('throttle:mfa');

// Invite preview (no auth required — preview before login)
Route::get('/invites/{token}', [InviteController::class, 'show'])
    ->middleware('throttle:10,1')
    ->where('token', '[A-Za-z0-9]{32,}');

// View-only share links (no auth). Only ciphertext and presigned URLs; 404 for anything
// unknown, revoked, expired or outside the link. Photos are looked up through the link only.
Route::middleware(['share.headers', 'throttle:share-public'])->group(function () {
    Route::get('/public/shares/{token}', [PublicShareController::class, 'show'])
        ->where('token', '[A-Za-z0-9]{32,128}');
    Route::get('/public/shares/{token}/photos/{photo}/original', [PublicShareController::class, 'original'])
        ->where('token', '[A-Za-z0-9]{32,128}')
        ->whereUuid('photo');
});

// Protected routes
Route::middleware(['auth:sanctum', 'throttle:api'])->group(function () {
    // Auth
    Route::post('/auth/logout', [AuthController::class, 'logout']);
    Route::post('/auth/refresh', [AuthController::class, 'refresh']);

    // MFA setup routes
    Route::get('/auth/mfa/methods', [MfaController::class, 'methods']);
    Route::post('/auth/mfa/totp/confirm', [MfaController::class, 'confirmTotp'])->middleware('throttle:mfa');
    Route::post('/auth/mfa/passkeys/register/verify', [MfaController::class, 'registerPasskeyVerify']);

    // Password-confirmed security changes
    Route::middleware('throttle:password-confirm')->group(function () {
        Route::post('/auth/mfa/totp/setup', [MfaController::class, 'setupTotp']);
        Route::delete('/auth/mfa/totp', [MfaController::class, 'disableTotp']);
        Route::post('/auth/mfa/passkeys/register/options', [MfaController::class, 'registerPasskeyOptions']);
        Route::delete('/auth/mfa/passkeys/{credential}', [MfaController::class, 'removePasskey']);
        Route::post('/auth/mfa/recovery-codes', [MfaController::class, 'regenerateRecoveryCodes']);
    });

    // User public key (scoped to users sharing a child with the requester)
    Route::get('/users/{user}/public-key', [EncryptionKeysController::class, 'publicKey']);

    // Children
    Route::get('/children', [ChildController::class, 'index']);
    Route::post('/children', [ChildController::class, 'store']);

    // Encrypted album archive import: creates an album the caller owns (ciphertext only)
    Route::post('/imports', [AlbumImportController::class, 'store'])->middleware('throttle:import');

    // Web Push (generic notifications; endpoint/keys are never returned)
    Route::get('/push/config', [PushController::class, 'config']);
    Route::post('/push/subscriptions', [PushController::class, 'subscribe'])->middleware('throttle:10,1');
    Route::delete('/push/subscriptions', [PushController::class, 'unsubscribe'])->middleware('throttle:10,1');
    Route::get('/push/preferences', [PushController::class, 'preferences']);

    // Storage info
    Route::get('/storage/disk-info', [StorageInfoController::class, 'diskInfo']);

    // System-wide quota
    Route::get('/quota', [QuotaController::class, 'show']);

    // User
    Route::put('/user/profile', [AuthController::class, 'updateProfile']);
    Route::put('/user/password', [AuthController::class, 'changePassword'])->middleware('throttle:password-confirm');
    Route::put('/user/keypair', [AuthController::class, 'setKeyPair'])->middleware('throttle:password-confirm');
    Route::put('/user/recovery-key', [AuthController::class, 'setRecoveryKey'])->middleware('throttle:password-confirm');
    Route::delete('/user/recovery-key', [AuthController::class, 'removeRecoveryKey'])->middleware('throttle:password-confirm');
    Route::put('/user/seen', [PhotoController::class, 'markSeen']);

    // Unified photo feed (across all children)
    Route::get('/photos', [PhotoController::class, 'feed']);
    Route::post('/photos/upload', [PhotoController::class, 'upload'])->middleware('throttle:upload');
    Route::post('/photos/upload-intent', [PhotoController::class, 'uploadIntent'])->middleware('throttle:upload-intent');
    Route::post('/photos/{uuid}/complete', [PhotoController::class, 'complete'])->middleware('throttle:upload')->whereUuid('uuid');
    Route::post('/photos/bulk-delete', [PhotoBulkController::class, 'destroy']);
    Route::post('/photos/bulk-tags', [PhotoBulkController::class, 'tags']);
    Route::post('/photos/share', [PhotoBulkController::class, 'share']);
    Route::get('/photos/{photo}', [PhotoController::class, 'show']);
    Route::get('/photos/{photo}/thumbnail', [PhotoController::class, 'thumbnail']);
    Route::patch('/photos/{photo}', [PhotoController::class, 'update']);
    Route::delete('/photos/{photo}', [PhotoController::class, 'destroy']);

    // Recents feed
    Route::get('/recents', [PhotoController::class, 'recents']);
    Route::get('/recents/unseen-count', [PhotoController::class, 'unseenCount']);

    // Memories ("on this day")
    Route::get('/memories', [MemoryController::class, 'index']);

    // Tags (per child, names are client-encrypted; owners, admins and uploaders manage them)
    Route::delete('/tags/{tag}', [TagController::class, 'destroy']);

    // Photo-Tag management
    Route::post('/photos/{photo}/tags', [TagController::class, 'attach']);
    Route::delete('/photos/{photo}/tags/{tag}', [TagController::class, 'detach']);

    // Photo comments (E2E-encrypted ciphertext only)
    Route::post('/photos/{photo}/comments', [CommentController::class, 'store']);
    Route::get('/photos/{photo}/comments', [CommentController::class, 'index']);
    Route::delete('/photos/{photo}/comments/{comment}', [CommentController::class, 'destroy']);

    // Child-scoped routes
    Route::middleware('child.member')->group(function () {
        Route::get('/children/{child}', [ChildController::class, 'show']);
        Route::put('/children/{child}', [ChildController::class, 'update']);
        Route::delete('/children/{child}', [ChildController::class, 'destroy']);
        Route::put('/push/preferences/{child}', [PushController::class, 'updatePreferences']);

        // Tags (ciphertext names only)
        Route::get('/children/{child}/tags', [TagController::class, 'index']);
        Route::post('/children/{child}/tags', [TagController::class, 'store'])->middleware('throttle:tags');

        // View-only share links (ciphertext labels and link-key wraps only)
        Route::get('/children/{child}/share-links', [ShareLinkController::class, 'index']);
        Route::post('/children/{child}/share-links', [ShareLinkController::class, 'store'])->middleware('throttle:share-links');

        // Export listings (ciphertext only, any member)
        Route::middleware('throttle:export')->group(function () {
            Route::get('/children/{child}/export/photos', [ChildExportController::class, 'photos']);
            Route::get('/children/{child}/export/comments', [ChildExportController::class, 'comments']);
        });

        // Invites (admin only)
        Route::middleware('child.admin')->group(function () {
            Route::post('/children/{child}/invite', [InviteController::class, 'store'])->middleware('throttle:invite');
            Route::delete('/children/{child}/members/{user}', [ChildMembershipController::class, 'removeMember']);
            Route::patch('/children/{child}/members/{user}/permissions', [ChildMembershipController::class, 'updatePermissions']);
        });

        Route::post('/children/{child}/leave', [ChildMembershipController::class, 'leave']);
        Route::post('/children/{child}/access-reminder', [ChildMembershipController::class, 'requestAccessReminder'])
            ->name('children.access-reminder');

        // Owner only
        Route::middleware('child.owner')->group(function () {
            // Encrypted album archive import into an album created by POST /imports
            Route::middleware('throttle:import')->group(function () {
                Route::get('/imports/{child}', [AlbumImportController::class, 'show']);
                Route::post('/imports/{child}/comments', [AlbumImportController::class, 'comments']);
            });
            Route::post('/imports/{child}/photos', [PhotoController::class, 'importUpload'])->middleware('throttle:upload');
            Route::post('/imports/{child}/photos/{uuid}/complete', [PhotoController::class, 'importComplete'])
                ->middleware('throttle:upload')
                ->whereUuid('uuid');

            Route::patch('/children/{child}/members/{user}', [ChildMembershipController::class, 'updateRole']);

            // Password reset links for members (album owners are reset with the artisan command)
            Route::middleware('throttle:reset-links')->group(function () {
                Route::post('/children/{child}/members/{user}/password-reset', [MemberResetLinkController::class, 'store'])->whereNumber('user');
                Route::delete('/children/{child}/members/{user}/password-reset', [MemberResetLinkController::class, 'destroy'])->whereNumber('user');
            });
            Route::post('/children/{child}/transfer-ownership', [ChildMembershipController::class, 'transferOwnership'])
                ->middleware('throttle:password-confirm');
        });
    });

    // Invite acceptance
    Route::post('/invites/{token}/accept', [InviteController::class, 'accept']);

    // Pending invites (invites the current user has sent that haven't been accepted)
    Route::get('/invites/pending', [InviteController::class, 'pending']);
    Route::delete('/invites/{invite}', [InviteController::class, 'destroy']);

    // Share links (revocation: the creator or an owner/admin of the link's child)
    Route::delete('/share-links/{shareLink}', [ShareLinkController::class, 'destroy'])->whereNumber('shareLink');

    // Encryption Keys
    Route::get('/encryption-keys', [EncryptionKeysController::class, 'index']);
    Route::post('/encryption-keys', [EncryptionKeysController::class, 'store']);
    Route::put('/encryption-keys/recovery-copies', [EncryptionKeysController::class, 'storeRecoveryCopies']);
    Route::get('/encryption-keys/pending-grants', [EncryptionKeysController::class, 'pendingGrants']);
    Route::post('/encryption-keys/wrap-for-invitee', [EncryptionKeysController::class, 'wrapForInvitee']);
});
