<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

/**
 * Encrypted album archive import (F14). Import refs are opaque ids taken from the
 * archive so a re-run resumes instead of duplicating. The original comment author
 * is ciphertext under the child DEK; the importer becomes the comment's user.
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::table('children', function (Blueprint $table) {
            $table->uuid('import_archive_id')->nullable();
            $table->unique(['created_by', 'import_archive_id'], 'uniq_children_import_archive');
        });

        Schema::table('child_photo', function (Blueprint $table) {
            $table->string('import_ref', 64)->nullable();
            $table->unique(['child_id', 'import_ref'], 'uniq_child_photo_import_ref');
        });

        Schema::table('tags', function (Blueprint $table) {
            $table->string('import_ref', 64)->nullable();
            $table->unique(['child_id', 'import_ref'], 'uniq_tags_import_ref');
        });

        Schema::table('comments', function (Blueprint $table) {
            $table->string('import_ref', 64)->nullable();
            $table->text('original_author_enc')->nullable();
            $table->string('iv_original_author', 32)->nullable();
            $table->unique(['photo_id', 'import_ref'], 'uniq_comments_import_ref');
        });
    }

    public function down(): void
    {
        Schema::table('comments', function (Blueprint $table) {
            $table->dropUnique('uniq_comments_import_ref');
            $table->dropColumn(['import_ref', 'original_author_enc', 'iv_original_author']);
        });

        Schema::table('tags', function (Blueprint $table) {
            $table->dropUnique('uniq_tags_import_ref');
            $table->dropColumn('import_ref');
        });

        Schema::table('child_photo', function (Blueprint $table) {
            $table->dropUnique('uniq_child_photo_import_ref');
            $table->dropColumn('import_ref');
        });

        Schema::table('children', function (Blueprint $table) {
            $table->dropUnique('uniq_children_import_archive');
            $table->dropColumn('import_archive_id');
        });
    }
};
