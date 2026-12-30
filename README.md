# Discord Agent

**Your VS Code coding agents, in your pocket.** Start them, talk to them, approve their commands and watch them work, from Discord on any device.

![A Discord server with a folder of agent chats, and an agent that asks permission to run a command](assets/preview.svg)

You give an agent a task, walk away from your desk, and it stops two minutes later to ask if it may run the tests. With Discord Agent, your phone buzzes, you read the exact command, press **Allow**, and it goes on.

The bot runs on your own PC and connects to the VS Code that is open there. Discord and the Agents window show **the same chats**, so you can start one at your desk and go on from the couch.

## Why you will like it

- 📱 **Work from anywhere.** Everything runs through Discord, so there is no extra app for your phone and no port to open.
- 🔴 **Follow it live.** Answers update while the agent writes, with a Stop button.
- ✅ **Stay in control.** When an agent needs permission, you see the exact command with **Allow** and **Deny**.
- 🔔 **Only hear what matters.** You are mentioned when an agent is done, fails, needs permission or has a question. All other messages are silent.
- 🗂️ **Everything has its place.** A folder is a category, a chat is a channel and a sub-agent is a thread.
- 🎛️ **Choose how it works.** Change the model, thinking effort, context size, agent, mode and permissions, and save your favorites as presets.
- 🖼️ **Send pictures and files.** Drop a screenshot in the chat. Pictures that the agent makes come back.
- 🧭 **Steer or queue.** Write while it works to change its course, or use `/queue` to line up the next task.
- 👥 **Work together.** Several people can share one server, each with their own laptop. You decide who may use yours.

## Get started

You need a Windows PC, a Discord account, and [VS Code](https://code.visualstudio.com) signed in with a GitHub account that can use GitHub Copilot.

```powershell
git clone https://github.com/samiwell-07/discord-agent.git
cd discord-agent
.\setup.cmd
```

The setup opens the right pages, tells you what to click, and starts the bot. Then, in the `start-here` channel it makes in Discord:

1. `/project add` links a folder on your PC.
2. `/new` starts an agent in it.

New to this? [SETUP.md](SETUP.md) explains every step. You do not need to know how to code.

## How it works

```mermaid
flowchart LR
  phone["Discord<br/>phone, tablet or PC"] <--> bot["Your bot<br/>on your PC"]
  bot <--> code["VS Code<br/>on the same PC"]
  code <--> files["Your projects"]
```

| In Discord | What it is |
|---|---|
| `general-view` | Every laptop in the server, with what its agents are doing |
| `start-here` | Your channel for commands, with a live map of all your chats |
| 📁 Category | A folder on your PC |
| Channel | A chat with an agent |
| Thread | A sub-agent, or a command that runs in the background |

In the map, 🌀 is working, ⚪ is finished and 🟡 needs you.

## Commands

| Command | What it does |
|---|---|
| `/new` | Start a chat |
| `/queue` | Send a message for when the agent is done |
| `/stop` | Stop the agent |
| `/status` | See what every agent is doing |
| `/changes` | See what changed since the last commit, with the whole diff |
| `/settings` | Change the model, mode, permissions and more |
| `/preset` | Save settings under a name, and use them again |
| `/rename`, `/remove`, `/restore` | Tidy up your chats |
| `/project` | Link, remove, lock and unlock folders |
| `/access` | Choose who can use your laptop |
| `/notifications`, `/max_prompts` | Choose what Discord shows and when it notifies you |

Or skip the commands and just write in a chat.

## Is it safe?

An agent can change files and run commands on your PC, so read this before you start.

- **Only you can use it.** The bot ignores everyone who is not in your `.env` file or did not get access with `/access give`.
- **Agents ask first.** New chats ask for permission unless you choose otherwise. A chat that is set to Allow all, here or in VS Code, does not ask. People you give access cannot press Allow, unless you give them that right too.
- **Everyone in the server can read your chats.** Use a private server, or hide a folder with `/project lock`. The owner and administrators of a server always see everything.
- **Your chats go through Discord.** What an agent writes, and the commands and diffs it shows, are sent to Discord like any other message. Do not use it for code that may not leave your PC.
- **Your bot token is a password.** It stays in `.env` on your PC, which Git ignores. If someone saw it, reset it in Discord's Developer Portal.

## Good to know

- The bot works only while its window and VS Code are open and the PC is awake. Messages you send while it is off are not read later.
- It has only been tested on Windows.
- It uses the agent connection of VS Code, which is new and can change. If something stops working, update VS Code and the bot first.
- Files you send can be up to 8 MB in total per message.
- A folder shows up to 50 chats, because Discord allows 50 channels in a category.

## Settings

The setup fills these in for you. They are in the `.env` file, and [.env.example](.env.example) explains each one.

| Setting | What it is |
|---|---|
| `DISCORD_TOKEN` | The token of your bot |
| `DISCORD_SERVER_ID` | The server it works in |
| `ALLOWED_USER_IDS` | Who fully controls this laptop. Only your own ID belongs here |
| `LAPTOP_NAME`, `LAPTOP_LETTERS` | How this laptop is shown in Discord |
| `ONE_CATEGORY` | Show the whole laptop as one category |
| `CHATS_AS_THREADS` | Show chats as threads below their folder |

## Work on the code

The bot is written in TypeScript and runs on Node.js 22.12 or newer. The code is in [plugin/src](plugin/src).

```powershell
cd plugin
npm install
npm run check   # types
npm test        # tests
npm start       # start the bot
```

Found a bug or have an idea? Open an issue. Pull requests are welcome. Never put your token or `.env` file in one.

## License

[MIT](LICENSE). This project is not affiliated with Discord, GitHub or Microsoft.
