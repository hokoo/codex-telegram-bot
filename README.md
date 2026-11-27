# Local Codex in Telegram

A single-user Telegram bot for local Codex sessions. In private chat mode, the bot connects to one selected session. Set `TELEGRAM_GROUP_ID` to link selected sessions to separate topics in one forum group.

## First run

1. Create a bot with `/newbot` in [@BotFather](https://t.me/BotFather). Open a private chat with the new bot and press **Start**.
2. Set `TELEGRAM_BOT_TOKEN` in `.env`. For private chat mode, set `BRIDGE_THREAD_ID` to the UUID of the Codex session you want to use. Run `printenv CODEX_THREAD_ID` from that session to find it.
3. Run the command below to find your numeric Telegram user ID. Send the bot the one-time code shown in the terminal and copy the displayed ID into `TELEGRAM_USER_ID` in `.env`.

   ```sh
   npm start -- --id
   ```

4. Run `npm start` and leave the process running.
5. Send `/status` to see the connected session UUID. Send “Reply with hello” to test both directions. The bot reacts with ✍ when Codex accepts your message into its queue.

## Switch sessions in WSL

Open the desired Codex session and ask Codex to **connect this chat to Telegram**, or run `/home/itron/reps/codex-telegram-bot/use-this-session` from the session. The running bot picks up the selection. Send `/status` in Telegram to verify the connected session UUID.

The bot saves the selection in `.bridge-thread` for future launches and uses `BRIDGE_THREAD_ID` from `.env` until the first selection. Restart the bot with Ctrl+C and `npm start` after updating its code.

## Forum topics

1. Create a private supergroup and enable topics. Add the bot as an administrator with permissions to **manage topics**, **delete messages**, and send messages. Check who can see the group before posting tasks.
2. Find the group ID using either method.
   - Start the bot with `npm start` while `TELEGRAM_GROUP_ID` is unset. From your own account, send `/whereami` or `/whereami@YourBotUsername` in the group. The bot returns `TELEGRAM_GROUP_ID` and prompts you to enable topics if needed.
   - With a group message link such as `https://t.me/c/1234567890/42`, take the number immediately after `/c/`. Add `1000000000000` and negate the result. In this example, the group ID is `-1001234567890`. Verify that the link points to the intended group.
3. Stop the private chat process if it is running, set `TELEGRAM_GROUP_ID` in `.env`, and run `npm start`. Forum mode starts with explicitly linked sessions and uses its own registry.
4. From the desired Codex session, run `/home/itron/reps/codex-telegram-bot/use-this-session` or ask Codex to **connect this chat to Telegram**. The helper prints the topic link. Running it again from the same session returns the existing link, including after a bot restart.

Messages from the owner in a linked topic enter that session's queue. Codex replies appear in the corresponding topic. Commands and prompts are scoped to the configured group and owner, and prompts require a linked topic. Run `/status` in a topic to see its Codex session UUID, link, and connection status. Run `/whereami` to see the group and topic IDs.

Manage a topic with `/close`, `/reopen`, or `/delete confirm` in Telegram. From the linked Codex session, use `use-this-session close`, `use-this-session reopen`, or `use-this-session delete --confirm`. Closing pauses forwarding and reopening resumes it. Deleting permanently removes the **Telegram topic and its messages**. The local Codex session remains available and can be linked again to create a new topic. Attaching an already linked closed topic returns its link and status. Run `use-this-session status` to check the connection locally.

The `.forum-<bot-id>-<group-id>.json` registry stores linked sessions with permissions set to `0600`. Keep it across restarts. The helper connects to the running bot through the owner-only `.forum-control.sock`. Run the helper and bot under the same Linux account. If a session becomes unavailable, `/status` and the helper can retry the connection. A status of `offline` means replies are currently paused.

If Telegram fails to confirm topic creation, the bot records the `creating` state to prevent duplicate topics. Check the group in Telegram. If the topic exists, verify its numeric ID and run `use-this-session recover TOPIC_ID --confirm` from the same session. If the topic is absent, stop the bot, back up the registry, remove only that session's `creating` entry, and restart the bot. If a close, reopen, or delete operation has an unknown outcome, check the topic in Telegram before retrying. The bot records the transitional state and pauses forwarding.

## Use the bot

Send tasks as plain text. If Codex is busy, it handles new messages according to its queue rules. The selected Codex session handles permission requests. Stop the bridge with Ctrl+C.

Codex sends non-blocking questions from `request_user_input_async` as separate messages, one per question, with any available choices. Use **Reply** on the specific question from the same private chat or topic. The bot submits your answer to the active Codex turn and reacts to your reply with ✍ once Codex accepts it. Regular messages enter the queue. Replies to closed questions receive a status message. If the turn has ended, send a new message with your clarification. Approval requests and blocking tools use the Codex interface.

The `.questions-<bot-id>.json` file stores mappings between questions and Telegram message IDs with permissions set to `0600`. The mappings survive bot restarts and store question metadata only. If a question or answer has an unknown delivery status, check the Codex turn before retrying. After updating Codex, run `npm test` and verify the route in a separate session. Ask for two non-blocking questions and answer the second first to confirm that the first stays open.

The bot forwards new replies while connected. Codex retains the history generated while the bot is disconnected. Restart the bridge after restarting the Codex daemon. If a task submission fails with an uncertain result, check the queue and session history before sending it again.

## Install in another directory

Use Linux with `flock`, Node.js 22.16 or later, and Codex CLI with the `queue` and `app-server daemon version` commands. Tested with Codex 0.172.0 and Node.js 24.13.1. Run the bot as the same Linux user who runs Codex.

```sh
npm ci
install -m 600 .env.example .env
```

Configure `.env` as described above. If the daemon is stopped, run `codex app-server daemon start`. The terminal and bot must use the same daemon.

The bot receives Telegram updates by long polling. Use a dedicated bot token with `getUpdates` available. The process discovers the Unix socket using `codex app-server daemon version` and subscribes to selected sessions using `thread/resume`. [Codex App Server](https://learn.chatgpt.com/docs/app-server) · [Telegram Bot API](https://core.telegram.org/bots/api#getupdates)

## Tests

Run `npm test` to check both modes, topic isolation, repeated linking, restarts, non-blocking question replies, and topic creation and delivery failures. The suite also exercises the installed Codex CLI against a temporary Unix socket. Tests run locally without a Telegram token.
