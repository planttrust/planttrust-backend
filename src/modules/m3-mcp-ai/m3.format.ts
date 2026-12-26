/** Formats LKR amounts for the assistant's text, e.g. 5000000 → "5,000,000". */
export const lkr = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
