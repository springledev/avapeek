<?php

namespace App\Models;

use Database\Factories\ChildFactory;
use Illuminate\Database\Eloquent\Factories\HasFactory;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsToMany;
use Illuminate\Database\Eloquent\Relations\HasMany;
use Illuminate\Database\Eloquent\Relations\HasOne;
use Illuminate\Support\Str;

/** @use HasFactory<ChildFactory> */
class Child extends Model
{
    /** @use HasFactory<ChildFactory> */
    use HasFactory;

    public const AVATAR_PALETTE = [
        '#FF6B6B', '#4ECDC4', '#45B7D1', '#96CEB4', '#FFEAA7',
        '#DDA0DD', '#98D8C8', '#F7DC6F', '#BB8FCE', '#85C1E9',
    ];

    protected $fillable = [
        'name_enc',
        'iv_name',
        'slug',
        'birth_date_enc',
        'iv_birth_date',
        'avatar_color',
        'created_by',
        'import_archive_id',
    ];

    /**
     * Random, never derived from the child's name.
     */
    public static function generateUniqueSlug(): string
    {
        do {
            $slug = Str::lower(Str::random(10));
        } while (static::where('slug', $slug)->exists());

        return $slug;
    }

    public static function paletteColorFor(int $id): string
    {
        return self::AVATAR_PALETTE[$id % count(self::AVATAR_PALETTE)];
    }

    public function users(): BelongsToMany
    {
        return $this->belongsToMany(User::class, 'child_users')
            ->withPivot('role', 'relationship', 'can_upload', 'joined_at');
    }

    public function encryptionKeys(): HasMany
    {
        return $this->hasMany(EncryptionKey::class);
    }

    public function photos(): BelongsToMany
    {
        return $this->belongsToMany(Photo::class, 'child_photo')
            ->withPivot('encrypted_pek', 'iv_pek');
    }

    public function tags(): HasMany
    {
        return $this->hasMany(Tag::class);
    }

    public function shareLinks(): HasMany
    {
        return $this->hasMany(ShareLink::class);
    }

    public function storageUsage(): HasOne
    {
        return $this->hasOne(StorageUsage::class);
    }

    public function invites(): HasMany
    {
        return $this->hasMany(Invite::class);
    }
}
