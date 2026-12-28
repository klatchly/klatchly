import { log } from './log.js';
import { ConnectorError } from './connector.js';
import { readAfterReply } from './reading.js';
import { MAX_TEXT, validId } from './relay.js';
import type { ConnectorModule } from './registry.js';
import { connectorFor, failureOf, from } from './sources.js';

// What a space that sends on the user's behalf from outside the app (ext/share: a link shared from another app)
// gets: a plain text message sent the way the composer sends it (POST /api/chats/:id/messages: the chat's connector's
// send, then the discreet-reading receipt where replying always tells), in any chat of a connector that is on. Handed
// out by the registry to the spaces that declare it (ServerSpace.sends), bound to their package: every send is logged
// with its id and the text's length, never with the text or the chat; nothing once the package is off. Since API 1.24.
// Since 2.21, editing and deleting (for everyone) one of the user's own messages too, as the composer's message menu
// does (PUT / DELETE /api/chats/:id/messages/:mid): which of them a package may change is the package's to decide
// (ext/mcp: only what the same connection sent); the connector still refuses anything that is not the user's own.

export interface ChatSender {
  /** Whether a chat id names a chat of a connector that is on (the id checked as the core's routes do). */
  canSend(chatID: string): boolean;
  /**
   * Sends `text` (trimmed non-empty, at most MAX_TEXT characters) in the chat, in the user's name, as the composer
   * does. Throws a ConnectorError: 400 'bad_request' (id or text), 404 'not_found' (no connector of it on), and the
   * connector's own errors (the sdk's fail answers them).
   */
  send(chatID: string, text: string): Promise<{ chatID?: string; pendingMessageID?: string }>;
  /**
   * Replaces the text of one of the user's own text messages (its stored id, not a send's pending one), as the
   * composer's edit does. Throws a ConnectorError only: 400 'bad_request' (ids or text, as send's), 404 'not_found'
   * (no connector of it on), 409 'unsupported' (its connector edits nothing), 409 'forbidden_message' (not one of the
   * user's own, deleted, or with attachments), else the source's failure as its connector maps it (status and code,
   * e.g. a network that no longer lets an old message be edited). (2.21.0)
   */
  edit(chatID: string, messageID: string, text: string): Promise<void>;
  /** Deletes one of the user's own messages for everyone, as the composer's menu does; the same errors as edit. (2.21.0) */
  deleteMessage(chatID: string, messageID: string): Promise<void>;
}

/** A connector's failure as a ConnectorError: its own choice as it is, else the status and code its connector maps it to. */
function asConnectorError(e: unknown, source: ConnectorModule): ConnectorError {
  if (e instanceof ConnectorError) return e;
  const f = failureOf(e, source);
  return new ConnectorError(f.status, f.code ?? 'upstream');
}

/** The sender of one package. `live`: whether that package is on (the registry's); once off, every send is refused. */
export function chatSender(pkg: string, live: () => boolean = () => true): ChatSender {
  /** The connector of a chat a message of it may be changed in, or the ConnectorError to throw. */
  const changing = (chatID: string, messageID: string): ConnectorModule => {
    if (!live()) throw new ConnectorError(404, 'not_found');
    if (!validId(chatID) || !validId(messageID)) throw new ConnectorError(400, 'bad_request');
    const source = connectorFor(chatID);
    if (!source) throw new ConnectorError(404, 'not_found');
    return source;
  };
  return {
    canSend: (chatID) => live() && validId(chatID) && !!connectorFor(chatID),
    async send(chatID, text) {
      if (!live()) throw new ConnectorError(404, 'not_found');
      if (!validId(chatID) || typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) throw new ConnectorError(400, 'bad_request');
      const source = connectorFor(chatID);
      if (!source) throw new ConnectorError(404, 'not_found');
      const r = await from(source, () => source.send(chatID, { text }));
      void readAfterReply(source, chatID);
      log('chatsender', 'send', { pkg, source: source.id, chars: text.length });
      return { ...(r.chatID ? { chatID: r.chatID } : {}), ...(r.pendingMessageID ? { pendingMessageID: r.pendingMessageID } : {}) };
    },
    async edit(chatID, messageID, text) {
      const source = changing(chatID, messageID);
      if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) throw new ConnectorError(400, 'bad_request');
      const edit = source.edit?.bind(source);
      if (!edit) throw new ConnectorError(409, 'unsupported');
      try {
        await from(source, () => edit(chatID, messageID, text));
      } catch (e) {
        throw asConnectorError(e, source);
      }
      log('chatsender', 'edit', { pkg, source: source.id, chars: text.length });
    },
    async deleteMessage(chatID, messageID) {
      const source = changing(chatID, messageID);
      const del = source.deleteMessage?.bind(source);
      if (!del) throw new ConnectorError(409, 'unsupported');
      try {
        await from(source, () => del(chatID, messageID, true));
      } catch (e) {
        throw asConnectorError(e, source);
      }
      log('chatsender', 'delete', { pkg, source: source.id });
    },
  };
}
