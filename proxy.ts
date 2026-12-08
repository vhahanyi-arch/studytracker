import { clerkMiddleware } from '@clerk/nextjs/server';
import { isPreview, NO_PREVIEW_CLERK_SECRET_KEY, previewClerkSecretKey } from '@/lib/preview-env';

// A preview signs in with its own key name (PREVIEW_CLERK_SECRET_KEY), which
// older code ignores; if missing or equal to the live key, fail closed rather
// than falling back to CLERK_SECRET_KEY. Everywhere else Clerk reads
// CLERK_SECRET_KEY as before.
const previewSecretKey = previewClerkSecretKey();
export default isPreview()
  ? clerkMiddleware({ secretKey: previewSecretKey ?? NO_PREVIEW_CLERK_SECRET_KEY })
  : clerkMiddleware();

export const config = {
  matcher: [
    '/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)',
    '/(api|trpc)(.*)',
  ],
};
