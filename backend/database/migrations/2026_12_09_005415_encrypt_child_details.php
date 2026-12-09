<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

/**
 * Child name and date of birth become client-side ciphertext (child DEK). Existing
 * plaintext values are dropped, not converted: the server cannot encrypt them.
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::table('children', function (Blueprint $table) {
            $table->dropColumn(['name', 'birth_date']);
        });

        Schema::table('children', function (Blueprint $table) {
            $table->text('name_enc')->default('');
            $table->string('iv_name', 32)->default('');
            $table->text('birth_date_enc')->nullable();
            $table->string('iv_birth_date', 32)->nullable();
        });

        Schema::table('invites', function (Blueprint $table) {
            $table->text('child_name_enc')->nullable();
            $table->string('iv_child_name', 32)->nullable();
        });
    }

    public function down(): void
    {
        Schema::table('invites', function (Blueprint $table) {
            $table->dropColumn(['child_name_enc', 'iv_child_name']);
        });

        Schema::table('children', function (Blueprint $table) {
            $table->dropColumn(['name_enc', 'iv_name', 'birth_date_enc', 'iv_birth_date']);
        });

        Schema::table('children', function (Blueprint $table) {
            $table->string('name', 100)->default('');
            $table->date('birth_date')->nullable();
        });
    }
};
