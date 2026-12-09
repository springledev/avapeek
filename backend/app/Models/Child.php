<?php

namespace App\Models;

use Database\Factories\ChildFactory;
use Illuminate\Database\Eloquent\Factories\HasFactory;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsToMany;
use Illuminate\Database\Eloquent\Relations\HasMany;
use Illuminate\Database\Eloquent\Relations\HasOne;

/** @use HasFactory<ChildFactory> */
class Child extends Model
{
    /** @use HasFactory<ChildFactory> */
    use HasFactory;

    protected $fillable = [
        'name_enc',
        'iv_name',
        'slug',
        'birth_date_enc',
        'iv_birth_date',
        'avatar_color',
        'created_by',
    ];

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

    public function storageUsage(): HasOne
    {
        return $this->hasOne(StorageUsage::class);
    }

    public function invites(): HasMany
    {
        return $this->hasMany(Invite::class);
    }
}
