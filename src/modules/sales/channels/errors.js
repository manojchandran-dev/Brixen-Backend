// A problem with an uploaded channel file or request, shown to the seller.
class ChannelError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

module.exports = { ChannelError };
