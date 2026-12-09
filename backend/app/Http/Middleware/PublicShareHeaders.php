<?php

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

/**
 * Headers for the unauthenticated share-link API: never cached by browsers or proxies,
 * never indexed, and no Referer that could carry the token onwards. Registered ahead of the
 * throttle in the middleware priority list (bootstrap/app.php) so 429 answers get them too.
 */
class PublicShareHeaders
{
    public function handle(Request $request, Closure $next): Response
    {
        $response = $next($request);

        $response->headers->set('Cache-Control', 'no-store, private');
        $response->headers->set('Referrer-Policy', 'no-referrer');
        $response->headers->set('X-Robots-Tag', 'noindex, nofollow');

        return $response;
    }
}
