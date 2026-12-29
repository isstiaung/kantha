/** How long work says what it is at: a text, and how much of how much is done where that is known. Null: nothing for now, a question is on screen. */
export type Say = (text: string | null, done?: number, total?: number) => void;
