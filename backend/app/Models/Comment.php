<?php

namespace App\Models;

use App\Observers\CommentPushObserver;
use Database\Factories\CommentFactory;
use Illuminate\Database\Eloquent\Attributes\ObservedBy;
use Illuminate\Database\Eloquent\Factories\HasFactory;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

/**
 * @method static CommentFactory factory(...$parameters)
 */
#[ObservedBy(CommentPushObserver::class)]
class Comment extends Model
{
    /** @use HasFactory<CommentFactory> */
    use HasFactory;

    protected $fillable = [
        'photo_id',
        'user_id',
        'body_encrypted',
        'iv_body',
        'import_ref',
        'original_author_enc',
        'iv_original_author',
    ];

    public function photo(): BelongsTo
    {
        return $this->belongsTo(Photo::class);
    }

    public function user(): BelongsTo
    {
        return $this->belongsTo(User::class);
    }
}
