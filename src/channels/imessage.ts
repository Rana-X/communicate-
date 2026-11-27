/**
 * iMessage channel via spectrum-ts + @spectrum-ts/imessage-local. Needs macOS, Messages.app
 * signed in to an Apple ID, Full Disk Access (reads chat.db) and Automation permission (sends
 * through osascript). The provider wraps @photon-ai/imessage-kit, which loads the native
 * `better-sqlite3` module under Node: rebuild it whenever the Node version changes.
 * Ignore group chats and from-me rows; persist the chat.db cursor in sync_state so a restart
 * neither replays history nor drops texts that arrived while the bot was down.
 * TODO: implement. See docs/design.md.
 */
export {};
