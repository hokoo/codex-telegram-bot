# Codex Telegram Bridge

Start a task in the Codex terminal and follow it from your phone. This bot connects Telegram to the same local Codex session so you can read progress and replies, send follow-up tasks, and answer questions while Codex works.

The bot runs on the same machine as Codex. It polls Telegram over an outbound connection and talks to the local Codex daemon through a Unix socket. Messages from your Telegram account join a running turn or enter the linked session's queue when idle. When Codex asks a question, replying to that question in Telegram sends your answer directly to the active turn. Keep the machine and bot running to receive updates. Setup requires a Telegram bot token and an existing Codex installation, with no webhook or public server.

Choose a **private chat** for one session or a **Telegram forum group** with a separate topic for each linked session. In both modes, the bot accepts tasks from the configured Telegram account.

## Requirements

- **Node.js 22.16 or later** with npm for installing dependencies and running the bot.
- **Codex CLI** with `queue` and `app-server daemon version`. The bot and Codex must run on the same machine under the same OS account, with access to the same local daemon over a Unix socket. Codex 0.172.0 is the tested version.
- **Shell tools** include Bash and util-linux `flock` for the startup lock. The session helper uses GNU `mv -T` when switching private chat sessions.
- **Telegram** requires a bot token from BotFather, your numeric Telegram user ID, and outbound HTTPS access to the Bot API. The bot uses `getUpdates` for long polling, so its token must have no active webhook.
- **Forum mode** also requires a Telegram supergroup with topics enabled, its numeric group ID, and a bot that can post and manage topics. Deleting topics also requires permission to delete messages.

### Platform compatibility

| Platform | Status |
| --- | --- |
| Ubuntu 20.04 on WSL2, x86-64 | Verified with Node.js 24.13.1 and Codex 0.172.0, including live Telegram question replies. Run the bot and Codex inside the same WSL distribution and keep the clone on its Linux filesystem. |
| Debian 12 in Docker, x86-64 | All 12 tests passed with Node.js 22.16.0 and Codex 0.172.0. The suite uses a simulated Telegram API and temporary Unix sockets. |
| Other Linux distributions and ARM64 | Expected to work when the requirements above are met. Runtime testing is still pending. |
| macOS | The documented commands use util-linux `flock` and GNU `mv -T`. The stock macOS tools require substitutions. Runtime testing is still pending. |
| Native Windows | The current launch scripts require Bash and Linux utilities. Use the WSL2 setup above. |

[Codex App Server transports](https://learn.chatgpt.com/docs/app-server) · [util-linux flock](https://github.com/util-linux/util-linux/blob/master/sys-utils/flock.1.adoc) · [GNU mv](https://www.gnu.org/software/coreutils/manual/html_node/mv-invocation.html)

## First run

From a fresh clone, install dependencies and create your configuration file.

```sh
npm ci
install -m 600 .env.example .env
```

If the local Codex daemon is stopped, run `codex app-server daemon start`. Use the same daemon for the bot and terminal sessions.

1. Create a bot with `/newbot` in [@BotFather](https://t.me/BotFather). Open a private chat with the new bot and press **Start**.
2. Set `TELEGRAM_BOT_TOKEN` in `.env`. For private chat mode, set `BRIDGE_THREAD_ID` to the UUID of the Codex session you want to use. Run `printenv CODEX_THREAD_ID` from that session to find it.
3. Run the command below to find your numeric Telegram user ID. Send the bot the one-time code shown in the terminal and copy the displayed ID into `TELEGRAM_USER_ID` in `.env`.

   ```sh
   npm start -- --id
   ```

4. Run `npm start` and leave the process running.
5. Send `/status` to see the connected session UUID. Send “Reply with hello” to test both directions. ✍️ means Codex accepted the message for the current turn or queue. 👨‍💻 replaces it when Codex begins processing that message.

Set `TELEGRAM_BOT_LANGUAGE=ru` in `.env` for a Russian interface or `en` for English (default). Restart the bot after changing the setting. It applies to buttons, statuses, instructions and bot replies in both chat modes. Codex messages, session titles and slash commands keep their original text.

## Start automatically on Linux or WSL2

Complete [First run](#first-run) and stop any bridge you started manually. On WSL2, systemd must be enabled in `/etc/wsl.conf`. Add `systemd=true` under `[boot]`, then restart the distribution when your Codex sessions are idle. To restart just that distribution, run `wsl.exe --terminate <Distro>` in PowerShell and open it again. [Microsoft's WSL systemd guide](https://learn.microsoft.com/en-us/windows/wsl/systemd)

Save the following as `/etc/systemd/system/codex-telegram-bot.service`. Replace `your-user` and the example paths with your Linux username, clone location, and the directories containing `codex`, `node`, and `npm`. Keep `User=` set to the account you use for Codex so the bot can reach the same local daemon and session data.

```ini
[Unit]
Description=Codex Telegram Bridge
Wants=network-online.target
After=network-online.target

[Service]
User=your-user
WorkingDirectory=/home/your-user/reps/codex-telegram-bot
Environment=PATH=/home/your-user/.npm-global/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/bin/bash -c 'codex app-server daemon start && exec npm start'
Restart=always
RestartSec=5s

[Install]
WantedBy=multi-user.target
```

Enable the service and check the log, then send `/status` in Telegram.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now codex-telegram-bot.service
sudo journalctl -u codex-telegram-bot.service -n 30 --no-pager
```

The service starts when Linux or the WSL distribution boots. WSL must already be running for Telegram to reach the bridge, and systemd services alone do not keep WSL running. If this service started the Codex daemon, restarting or stopping the service can also interrupt active Codex sessions.

## Switch sessions in private chat

In the Codex session you want to link, ask the agent to run `use-this-session` from your clone of this project. The helper reads that session's `CODEX_THREAD_ID` and the running bot picks up the selection. Send `/status` in Telegram to verify the connected session UUID.

The bot saves the selection in `.bridge-thread` for future launches and uses `BRIDGE_THREAD_ID` from `.env` until the first selection. Restart the bot with Ctrl+C and `npm start` after updating its code.

## Forum topics

1. Create a private supergroup and enable topics. Add the bot as an administrator with permissions to **manage topics**, **delete messages**, and send messages. Check who can see the group before posting tasks.
2. Find the group ID using either method.
   - Start the bot with `npm start` while `TELEGRAM_GROUP_ID` is unset. From your own account, send `/whereami` or `/whereami@YourBotUsername` in the group. The bot returns `TELEGRAM_GROUP_ID` and prompts you to enable topics if needed.
   - With a group message link such as `https://t.me/c/1234567890/42`, take the number immediately after `/c/`. Add `1000000000000` and negate the result. In this example, the group ID is `-1001234567890`. Verify that the link points to the intended group.
3. Stop the private chat process if it is running, set `TELEGRAM_GROUP_ID` in `.env`, and run `npm start`. Forum mode starts with explicitly linked sessions and uses its own registry.
4. In the Codex session you want to link, ask the agent to run `use-this-session` from your clone. The helper prints the topic link. Running it again from the same session returns the existing link, including after a bot restart.

In **General**, send `/sessions` or a text message. Session rows use 🟢 working, ⚪ idle, 🟡 waiting for approval, 🟠 waiting for input, 🔵 unloaded, 🔴 error, and 🟣 unknown. Use **Active**, **Inactive**, or **All** to browse sessions in your current Codex account; selecting one opens or links its topic. Choose **New session**, then select a model, its reasoning effort, and speed. **Fast** appears when the model supports it. Next, pick an existing project folder from recent sessions. You can optionally set `TELEGRAM_DEFAULT_PROJECT_DIR` to an absolute, existing folder to keep it at the top of that list. The bot creates and names a durable session, opens its topic, and sends a link. Send the first task in that topic. Repeated taps on a project picker continue the same creation. Open `/sessions` again to start another one.

### Multiple Codex accounts

Keep one bot and one Telegram group. Each Codex account needs its own `CODEX_HOME` and local app-server daemon. Start each daemon from the corresponding login, for example `CODEX_HOME=/home/user/.codex-other codex app-server daemon start`. Check its socket with `CODEX_HOME=/home/user/.codex-other codex app-server daemon version`. Do not share a home or socket between accounts. Set `TELEGRAM_CODEX_PROFILES` in `.env` to a JSON object with a default alias and named profiles, for example:

```sh
TELEGRAM_CODEX_PROFILES='{"default":"work","profiles":{"work":{"home":"/home/user/.codex","roots":["/home/user/work"]},"other":{"home":"/home/user/.codex-other","roots":["/home/user/other"]}}}'
```

`socketPath` can be set for a profile when daemon discovery is unavailable. Paths must be absolute. The bot lists sessions from each available profile with an alias. A stopped Codex service or failed identity check hides that profile and is reported in the list. Restore the configured profile and login, then open `/sessions` again. For multiple profiles, **New session** starts with a project folder, then loads the selected service's models, efforts and speeds. Configure a root for each account to offer a new folder before it has a recent session. Without roots, recent folders from each profile remain available. The bot checks the canonical folder and account again before starting a session. Private chat uses `use-this-session` from a Codex session with the matching `CODEX_HOME`. Its saved selection keeps the profile across restarts.

On a machine using the local quota-balancing binding, leaving `TELEGRAM_CODEX_PROFILES` unset reads its existing `codex.default`, `codex.roots`, `codex.accounts` and `codex.secondary` policy. The default alias uses `~/.codex`. Other aliases use `~/.codex-<alias>`. Start a Codex app-server daemon under each home. That policy checks the paid ChatGPT login for each profile. Its `login` values are SHA-256 hashes of normalized account emails. The bot only reads this local binding and never changes logins. For a generic setup without that binding, set `TELEGRAM_CODEX_PROFILES` explicitly as above. Keep the JSON and any local policy private. If using a service, start all profile services under the same Linux user before the bot, or provide their starts in your local service setup. The single-service example above covers one account.

Existing topics keep their recorded profile. Older records without a profile resolve to the configured default, so keep that default bound to its original login. If a folder now belongs to another profile or its alias is removed, `/status` explains the block. The topic and its history remain. Restore the original profile or start a new session and topic under the correct alias. A repeated UUID on two accounts cannot take over the other account's topic. For a safe rollback, back up the private registry and configuration, stop the bot, and restore every alias used by existing topics with the same homes, roots and identity checks. Use bot code that understands profile bindings. An empty `TELEGRAM_CODEX_PROFILES` value re-enables the local quota policy if that binding exists.

Messages from the owner in a linked topic join a running turn or enter the queue when idle. Codex replies appear in the corresponding topic. Commands and prompts are scoped to the configured group and owner, and prompts require a linked topic. An active session uses the ⚡ topic icon, including while waiting for approval or user input. Idle and unloaded sessions use the default topic icon. The bridge removes its old status prefix when it first updates an existing topic. Errors and lost connections preserve the last icon; `/status` reports an unreliable or stale activity status. Run `/status` in a topic to see its Codex session UUID, link, and connection status. Run `/whereami` to see the group and topic IDs.

Manage a topic with `/close`, `/reopen`, or `/delete confirm` in Telegram. From the linked Codex session, use `use-this-session close`, `use-this-session reopen`, or `use-this-session delete --confirm`. Closing pauses forwarding and reopening resumes it. Deleting permanently removes the **Telegram topic and its messages**. The local Codex session remains available and can be linked again to create a new topic. Attaching an already linked closed topic returns its link and status. Run `use-this-session status` to check the connection locally.

The `.forum-<bot-id>-<group-id>.json` registry stores linked sessions with permissions set to `0600`. Keep it across restarts. The helper connects to the running bot through the owner-only `.forum-control.sock`. Run the helper and bot under the same Linux account. If a session becomes unavailable, `/status` and the helper can retry the connection. A status of `offline` means replies are currently paused.

If Telegram fails to confirm topic creation, the bot records the `creating` state to prevent duplicate topics. For a session linked with `use-this-session`, check the group in Telegram. If the topic exists, verify its numeric ID and run `use-this-session recover TOPIC_ID --confirm` from the same session. If the topic is absent, stop the bot, back up the registry, remove only that session's `creating` entry, and restart the bot. For sessions created with the Telegram picker, follow the recovery steps below. If a close, reopen, or delete operation has an unknown outcome, check the topic in Telegram before retrying. The bot records the transitional state and pauses forwarding.

For a session created from the Telegram picker, you can recover an unconfirmed topic without a terminal: open the topic that Telegram created and send `/recover SESSION_UUID` there from the configured account. The pending panel shows the UUID. If topic creation failed definitively, use **Retry linking** in that panel; it retries the same session. If `thread/start` itself was not confirmed, the bot blocks another creation to avoid a duplicate. The `.forum-<bot-id>-<group-id>.json` registry holds the reservation. An empty Codex thread is persisted when the bot names it after creation. If both the bot and daemon stop between receiving its UUID and naming it, that UUID may no longer be resumable; inspect the reservation and Codex state before manual recovery.

## Use the bot

Send tasks as plain text. If Codex is busy, new messages join its running turn at the next model boundary. The selected Codex session handles permission requests. Stop the bridge with Ctrl+C.

Send a voice note or audio file of up to 20 MB in a private chat or an open linked topic. The bot keeps the original bytes in the private `.telegram-audio-<bot-id>/` directory and submits its absolute local path with any caption. If transcription is enabled, 💅 appears while the bot transcribes the audio. The usual ✍️ and 👨‍💻 reactions mark submission and processing. The file stays on disk for the session to open. You can delete it when you no longer need that path.

Set `TELEGRAM_TRANSCRIBE_AUDIO=true` in `.env` and restart the bot to add a transcript. The bot sends supported audio to ChatGPT's internal dictation endpoint using the local file-backed ChatGPT login from Codex. If dictation fails, the bot submits the original path and tells you in Telegram. When you reply to a pending Codex question with audio, a successful transcript goes directly to that question.

To send images in both directions, set `TELEGRAM_FORWARD_IMAGES=true` in `.env` and restart the bot. The default is `false`.

**Telegram → Codex.** Send a photo, an image as a file, or an album in your private chat or an open linked topic. Put your instructions in the caption. The bot submits one task containing the images in Telegram order with their captions and updates the reactions as Codex processes it. A separate text message is submitted separately and joins the running turn when one is active. The bot accepts JPEG, PNG, GIF and WebP up to 20 MB per image. [Telegram file downloads](https://core.telegram.org/bots/api#getfile)

Telegram delivers album members individually. The bot waits for two seconds of inactivity or ten items. It saves pending album metadata with the polling offset so it can finish collecting after a restart. If an image arrives after its album was submitted, the bot asks you to resend that image separately. The bridge stages downloads in the private `.telegram-images-<bot-id>/` directory and removes them once Codex confirms it holds its own copies. An unconfirmed submission retains its source files for recovery.

**Codex → Telegram.** A single image arrives as a photo or file. Several images arrive in order as a Telegram album in the same chat or open topic. The reply text becomes the caption when it fits within 1,024 characters. Longer text arrives in full before the images. Albums hold up to ten photos or ten documents. [Telegram album API](https://core.telegram.org/bots/api#sendmediagroup)

The bridge collects generated images until the final reply or the end of the turn. Codex must supply the image data or its saved file. A final reply can also embed project files or public photo URLs anywhere in the text, for example `![Before](screenshots/old.png) ![After](screenshots/new.png)`. Local paths may be absolute or relative to the session’s project folder. PNG and JPEG files up to 10 MB go as photos. Larger files, GIFs and WebP images go as documents up to 50 MB.

Codex sends non-blocking questions from `request_user_input_async` as separate messages, one per question, with any available choices. Use **Reply** on the specific question from the same private chat or topic. The bot submits your answer to the active Codex turn and reacts with 👨‍💻 when Codex begins processing it. Regular messages join a running turn or enter the queue when idle. Replies to closed questions receive a status message. If the turn has ended, send a new message with your clarification. Approval requests and blocking tools use the Codex interface.

The `.questions-<bot-id>.json` file stores mappings between questions and Telegram message IDs with permissions set to `0600`. The mappings survive bot restarts and store question metadata only. If a question or answer has an unknown delivery status, check the Codex turn before retrying. After updating Codex, run `npm test` and verify the route in a separate session. Ask for two non-blocking questions and answer the second first to confirm that the first stays open.

The bot forwards new replies while connected. Codex retains the history generated while the bot is disconnected. Restart the bridge after restarting the Codex daemon. If a task submission fails with an uncertain result, check the current turn, queue, and session history before sending it again.

## Tests

Run `npm test` to check both modes, topic isolation, repeated linking, restarts, non-blocking question replies, and topic creation and delivery failures. The suite also exercises the installed Codex CLI against a temporary Unix socket. Tests run locally without a Telegram token.
