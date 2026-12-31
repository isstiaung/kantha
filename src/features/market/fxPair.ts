/** What an exchange rate's row on Market data is known by, for a page that leads to it (`focusOn`): "USD/INR". */
export const fxPair = (base: string, quote: string): string => `${base}/${quote}`;
