import { MediaQuery } from 'svelte/reactivity';

/**
 * Is the viewport at least tablet wide (768 px)? Tables render only on a wide screen and cards
 * only on a narrow one, so a page never holds two copies of a form. The server renders the wide
 * layout (the console is desktop first).
 */
export const useWide = (): MediaQuery => new MediaQuery('min-width: 768px', true);
