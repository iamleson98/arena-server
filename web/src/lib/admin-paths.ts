// Safe for the browser bundle too (no server imports): the step-up pages and where admins land.
export const VERIFY_PATH = '/admin/verify';
export const ENROL_PATH = '/admin/enrol';
/** Where an admin lands after a step-up that names no usable `returnTo`. */
export const ADMIN_HOME = '/admin';
/** The form field that carries the authenticator code of an irreversible action (`requireFreshCode`). */
export const FRESH_CODE_FIELD = 'stepUpCode';
