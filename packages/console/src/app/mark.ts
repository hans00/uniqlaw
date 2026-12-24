/** Marks text for translation where it is defined (tables of labels); t() translates it where it is shown. In a file
 *  of its own, so the modules other apps use (chat-model, theme-presets) need nothing of the console. */
export const N = (text: string) => text;
