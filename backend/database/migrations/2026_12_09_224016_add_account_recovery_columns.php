<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

/**
 * Password recovery (F15). The recovery key wraps the user's private key and only a
 * bcrypt hash of its verifier is stored. Each own album key can carry a recovery copy
 * wrapped with the user's own public key. `keys_reset_at` marks an admin reset.
 * Reset links record who created them (null when made with the artisan command).
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::table('users', function (Blueprint $table) {
            $table->string('recovery_verifier_hash')->nullable();
            $table->text('recovery_wrapped_private_key')->nullable();
            $table->timestamp('recovery_key_created_at')->nullable();
            $table->timestamp('keys_reset_at')->nullable();
        });

        Schema::table('encryption_keys', function (Blueprint $table) {
            $table->text('recovery_dek')->nullable();
        });

        Schema::table('password_reset_tokens', function (Blueprint $table) {
            $table->foreignId('created_by')->nullable()->constrained('users')->nullOnDelete();
        });
    }

    public function down(): void
    {
        Schema::table('password_reset_tokens', function (Blueprint $table) {
            $table->dropConstrainedForeignId('created_by');
        });

        Schema::table('encryption_keys', function (Blueprint $table) {
            $table->dropColumn('recovery_dek');
        });

        Schema::table('users', function (Blueprint $table) {
            $table->dropColumn(['recovery_verifier_hash', 'recovery_wrapped_private_key', 'recovery_key_created_at', 'keys_reset_at']);
        });
    }
};
