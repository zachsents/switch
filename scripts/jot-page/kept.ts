// The worker's own way to its page, taken before Jot's sandbox takes it away from what runs in it.
export const post = self.postMessage.bind(self)
export const picture = self.createImageBitmap.bind(self)
