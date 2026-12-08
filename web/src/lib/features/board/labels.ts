// The words the board says to assistive technology. Passed in as a prop so the board keeps no
// dependency on the portal's i18n (another site can embed it with its own strings).
import type { Piece, Promotion } from './logic.ts';

export type BoardLabels = {
	/** Name of the board ("Chess board"). */
	board: string;
	/** "white knight". */
	piece: (piece: Piece) => string;
	/** Extra states read after a square: selected, a legal destination, last move, check, premove. */
	selected: string;
	destination: string;
	lastMove: string;
	check: string;
	premove: string;
	/** The promotion picker. */
	promotionTitle: string;
	promotionPiece: (piece: Promotion) => string;
	cancel: string;
};
