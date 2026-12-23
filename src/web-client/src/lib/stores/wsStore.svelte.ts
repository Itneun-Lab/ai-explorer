import { WsClient } from '../api/wsClient';

class WsStore {
  private _client: WsClient | null = null;

  /** Get the singleton WsClient, lazily creating + connecting it. */
  client(): WsClient {
    if (!this._client) {
      this._client = new WsClient();
      this._client.connect();
    }
    return this._client;
  }

  /** Force-close the stream (tests / teardown). */
  reset(): void {
    if (this._client) {
      this._client.disconnect();
      this._client = null;
    }
  }
}

export const wsStore = new WsStore();
