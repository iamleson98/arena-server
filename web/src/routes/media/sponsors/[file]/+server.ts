import { mediaDir } from '#lib/server/sponsors/media.js';
import { mediaResponse } from '#lib/server/sponsors/http.js';
import type { RequestHandler } from './$types';

// The file name must be `<64 hex>.<png|webp>`; anything else is a 404 before the disk is touched.
export const GET: RequestHandler = ({ params }) => mediaResponse(mediaDir(), params.file);
