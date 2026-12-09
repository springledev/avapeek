<?php

namespace App\Models;

use Database\Factories\ShareLinkFactory;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Database\Eloquent\Factories\HasFactory;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\BelongsToMany;
use Illuminate\Support\Str;

/**
 * A view-only link to a fixed set of a child's photos. The server keeps only the sha256 of
 * the token and per-photo PEK wraps under a link key it never sees.
 *
 * @method static ShareLinkFactory factory(...$parameters)
 */
class ShareLink extends Model
{
    /** @use HasFactory<ShareLinkFactory> */
    use HasFactory;

    public const TOKEN_LENGTH = 43;

    protected $fillable = [
        'child_id',
        'created_by',
        'token_hash',
        'label_enc',
        'iv_label',
        'expires_at',
        'revoked_at',
    ];

    protected $hidden = [
        'token_hash',
    ];

    protected $casts = [
        'expires_at' => 'datetime',
        'revoked_at' => 'datetime',
        'view_count' => 'integer',
    ];

    /**
     * A fresh random token (about 256 bits) for a new link. Only its hash is stored.
     */
    public static function generateToken(): string
    {
        return Str::random(self::TOKEN_LENGTH);
    }

    public static function hashToken(string $token): string
    {
        return hash('sha256', $token);
    }

    /**
     * The link a public token opens, or null when it is unknown, revoked, expired, or its
     * creator is no longer a member of the child (a removed member's links stop working).
     */
    public static function findUsableByToken(string $token): ?self
    {
        return self::query()
            ->where('token_hash', self::hashToken($token))
            ->active()
            ->whereExists(fn ($query) => $query->selectRaw('1')
                ->from('child_users')
                ->whereColumn('child_users.child_id', 'share_links.child_id')
                ->whereColumn('child_users.user_id', 'share_links.created_by'))
            ->first();
    }

    /**
     * @param  Builder<ShareLink>  $query
     */
    public function scopeActive(Builder $query): void
    {
        $query->whereNull('revoked_at')
            ->where(fn (Builder $q) => $q->whereNull('expires_at')->orWhere('expires_at', '>', now()));
    }

    /**
     * Photos in the link that are still linked to the link's child, with the link-key wraps.
     * A photo removed from the child drops out of the link.
     *
     * @return BelongsToMany<Photo, $this>
     */
    public function visiblePhotos(): BelongsToMany
    {
        return $this->photos()->whereExists(fn ($query) => $query->selectRaw('1')
            ->from('child_photo')
            ->whereColumn('child_photo.photo_id', 'photos.id')
            ->where('child_photo.child_id', $this->child_id));
    }

    /**
     * @return BelongsToMany<Photo, $this>
     */
    public function photos(): BelongsToMany
    {
        return $this->belongsToMany(Photo::class, 'share_link_photo')
            ->withPivot('encrypted_pek', 'iv_pek');
    }

    /**
     * @return BelongsTo<Child, $this>
     */
    public function child(): BelongsTo
    {
        return $this->belongsTo(Child::class);
    }

    /**
     * @return BelongsTo<User, $this>
     */
    public function creator(): BelongsTo
    {
        return $this->belongsTo(User::class, 'created_by');
    }
}
