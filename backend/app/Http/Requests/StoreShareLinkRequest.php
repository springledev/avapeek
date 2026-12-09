<?php

namespace App\Http\Requests;

use App\Rules\Base64Bytes;
use Illuminate\Foundation\Http\FormRequest;

/**
 * Only ciphertext is accepted: per-photo PEK wraps under the link key and an optional
 * label encrypted with the child DEK.
 */
class StoreShareLinkRequest extends FormRequest
{
    public const MAX_PHOTOS = 500;

    /** Allowed lifetimes in days; null means the link never expires. */
    public const EXPIRY_DAYS = [1, 7, 30];

    public function authorize(): bool
    {
        return true;
    }

    /**
     * A wrap is an AES-GCM-encrypted 32-byte key (48 bytes) and a 12-byte IV, both base64.
     *
     * @return array<string, array<int, mixed>>
     */
    public function rules(): array
    {
        return [
            'expires_in_days' => ['nullable', 'integer', 'in:'.implode(',', self::EXPIRY_DAYS)],
            'label_enc' => ['nullable', 'required_with:iv_label', 'string', 'max:1024', 'regex:/^[A-Za-z0-9+\/]+={0,2}$/'],
            'iv_label' => ['nullable', 'required_with:label_enc', 'string', 'size:32', 'regex:/^[0-9a-f]{32}$/i'],
            'photos' => ['required', 'array', 'min:1', 'max:'.self::MAX_PHOTOS],
            'photos.*' => ['required', 'array'],
            'photos.*.photo_id' => ['required', 'integer', 'distinct'],
            'photos.*.encrypted_pek' => ['required', 'string', new Base64Bytes(48)],
            'photos.*.iv_pek' => ['required', 'string', new Base64Bytes(12)],
        ];
    }
}
