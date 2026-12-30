# Set up your laptop

Follow this file from top to bottom to use the agents of your VS Code from Discord. You do not need to know how to code.

Every laptop runs its **own bot**, with its own secret token. Several laptops can be in one Discord server. Three letters before a name show which laptop it belongs to, for example ALE for Alex's laptop:

```
# general-view              ← every laptop with its agents, and all commands
# ale-start-here            ← yours: your commands, and a map of all your chats
# rob-start-here            ← the one of a friend, Robin
📁 ALE · one of your folders
   # its chats
📁 ROB · one of Robin's folders
   # its chats
```

This file calls your own channel `start-here`.

## Choose what you want

| You want to | Do |
|---|---|
| **A.** Have your own server | Steps 1 to 3 |
| **B.** Join a server that already has a laptop, such as a friend's | Steps 1 to 3 |
| **C.** Move a laptop that already works to another server | [Move to another server](#move-to-another-server) |
| **D.** Only use someone else's laptop from your phone | [Use someone else's laptop](#use-someone-elses-laptop) |

## What you need

- A Windows laptop. The bot has only been tested on Windows.
- A Discord account.
- A GitHub account that can use GitHub Copilot.

## 1. Get the code

Open **PowerShell** from the Start menu and run these lines. Skip what you already have.

```powershell
winget install Git.Git
winget install Microsoft.VisualStudioCode
```

Close PowerShell, open it again, and run:

```powershell
cd ~
git clone https://github.com/samiwell-07/discord-agent.git
```

Then open VS Code, sign in with your GitHub account, and install its updates (**Help → Check for Updates**). Send one message to an agent there. If that works in VS Code, it can work in Discord.

## 2. Run the setup

```powershell
cd ~\discord-agent
.\setup.cmd
```

You can also double-click `setup.cmd` in File Explorer. It installs what the bot needs, opens the right pages in your browser and tells you what to click and paste:

1. **Create your bot.** You make a bot on Discord's website and paste its token.
2. **You and this laptop.** You confirm your Discord account and choose a name for the laptop.
3. **Add the bot to a server.** For **A**, you open a link and click **Authorize**. For **B**, you send the link to the server's owner, who clicks it.
4. **Start.** The bot starts, and makes your `start-here` channel at the top of the server. The first three letters of the laptop's name are before it. To choose others, add a line such as `LAPTOP_LETTERS=WORK` to the `.env` file and start the bot again.

You can stop with `Ctrl+C` at any time. Run it again to continue where you stopped.

> **The token is a password.** Whoever has it controls your bot. Only paste it in the setup, never send it to anyone, and never use the token of another laptop. If someone saw it, click **Reset Token** on the Bot page and put the new one in the `.env` file.

It works when you see these two lines:

```
Alex Laptop#1234 is online. Press Ctrl+C to stop.
Connected to VS Code. 0 chats are in sync.
```

The setup saves your answers in the `.env` file, which stays on your laptop. Git ignores it, so it is never uploaded. Everyone in its `ALLOWED_USER_IDS` line fully controls your laptop, so only your own ID belongs there. You can give other people less access later with `/access give`.

To do it without the setup, copy `.env.example` to `.env`, fill it in, and run `npm install` and `npm start` in the `plugin` folder.

## 3. Add a folder and start a chat

1. In File Explorer, right-click the folder of a project and click **Copy as path**.
2. In your `start-here` channel, type `/project add` and paste the path in `folder`.
3. The folder appears as a 📁 category, with the chats it already has in VS Code.
4. Type `/new` and say what the agent should do.

You can also add a folder from the laptop: drag it onto `add-folder.cmd` in the `discord-agent` folder, or run `.\add-folder.cmd C:\dev\my-app` there.

With several laptops in one server, Discord shows each command once per bot. To see only yours, click **Add these to your account** in your `start-here` and then **Authorize**. After about a minute, your bot takes its commands out of the server, so only you see them. The others do the same with theirs.

## Make Discord quiet

- Right-click the server → **Notification Settings** → **Only @mentions**.
- Right-click each 📁 folder → **Mute Category** → **Until I turn it back on**. A closed folder then hides all its chats, also those with new messages. A chat that mentions you still shows.
- A chat shows its latest 15 prompts in Discord, and VS Code keeps the rest. `/max_prompts` changes the number, and 0 shows all. For this, the server's owner opens **Server Settings** → **Roles** → your bot → **Permissions** and turns on **Manage Messages**.
- Let the bot tidy its threads, so that ended background commands leave nothing behind and each sub-agent keeps one thread: the server's owner opens **Server Settings** → **Roles** → your bot → **Permissions** and turns on **Manage Threads**.
- Let the bot tidy `start-here`, where it pins its own two messages and deletes any other after ten minutes: right-click the channel → **Edit Channel** → **Permissions** → **Advanced permissions**, add your bot with **+**, turn on **Manage Messages** and **Pin Messages**, and save. In someone else's server, its owner has to do this.

## Close a whole laptop at once

Normally each folder is its own category, with the letters of your laptop. You can also put everything of yours in one 💻 category with the laptop's name instead:

1. In the `discord-agent` folder, open the settings with `notepad .env` and add the line `ONE_CATEGORY=yes`.
2. Start the bot again. The laptop is now one 💻 category with its own `start-here`, with a 📁 line for each folder and its chats right below it. Your chats move there with their messages.
3. Mute the 💻 category once, as above. Its arrow then hides everything in it.

One category holds 50 channels, so that is the most a laptop can show: its folders and chats together. A folder can then no longer be private on its own, only the whole laptop. `ONE_CATEGORY=no` changes it back.

### Show the chats as a tree

Discord only indents threads. With `CHATS_AS_THREADS=yes` in `.env`, each folder is a 📁 channel in the 💻 category, and each chat is a thread below it. Know this before you turn it on:

- Sub-agents and background commands are not shown, because a thread cannot hold another one. Their permission requests still show in the chat.
- Each open chat starts again in a thread with its last answer, and its old channel is deleted. The whole chat stays in VS Code.
- Discord adds a small note to a thread each time its title changes, and lists a thread only for you and the people who write in it.

`CHATS_AS_THREADS=no` changes it back, and the chats get channels again.

## Every day

| To | Do |
|---|---|
| Start the bot | Run `setup.cmd` again. It keeps your settings |
| Stop the bot | Press `Ctrl+C` in its window |
| Update the bot | Stop it, run `git pull` in the `discord-agent` folder, then start it again |

The bot only works while its window and VS Code are open and the laptop is awake. Messages you send while it is off are not read later.

## Who can see and do what

- **See:** everyone in the server can read the chats of every laptop in it. To keep a folder for yourself, type `/project lock` and pick it. Nobody else can then see or use it, also not the people you gave access. `/project unlock` undoes it. The server's owner and administrators always see everything. A lock hides the folder in Discord, but it does not protect its files: someone who can press Allow can still have an agent in another folder open them. To share nothing at all, choose **A** and invite nobody.
- **Do:** only you can use your laptop. Others can read your chats but not write in them until you use `/access give`. Discord still lets the server's owner write everywhere, but your bot ignores it without access.
  If others can still write in your chats, your bot does not have the **Manage Roles** permission. The server's owner opens the bot's link again and clicks **Authorize** to add it.
- **Allow:** people with access still cannot approve commands on your laptop, unless you also set `can-approve` to True. Only do that for people you fully trust, because an agent can then do anything on your laptop for them.

## Use someone else's laptop

**With your own laptop in the server**, you keep using your own bot:

1. Both laptops need the latest version of the bot, and must show in `general-view` with 💻. One with 🖥️ needs an update.
2. The other laptop's owner types `/access give` and picks you. They do this again when they gave you access before your laptop was in `general-view`.
3. Type `/new` in `start-here`. It asks whose laptop it is for, and then shows the folders and presets of that laptop. In a chat of that laptop, `/new` starts another one in the same folder at once.
4. In a chat of that laptop, write to its agent, or use your commands: `/remove` marks the chat as done, `/settings` and `/model` change it, and `/preset use` gives it the settings of your own preset.

**Without a laptop**, you do not need to install anything:

1. Join the server.
2. The laptop's owner types `/access give` and picks you.
3. Click **Add them to yours** in that laptop's `start-here`, so that you see its commands.
4. Write in one of the laptop's chats, or type `/new` there.

You cannot write in a chat that is set to Allow all, unless the owner also set `can-approve` to True.

The bots pass commands for another laptop to each other in `general-view`. Everyone who can see that channel can read them there for some seconds.

## Move to another server

A laptop is in one server at a time.

1. Stop the bot with `Ctrl+C`.
2. In Discord, turn on **User Settings → Advanced → Developer Mode**. Right-click the icon of the new server and click **Copy Server ID**.
3. In the `discord-agent` folder, open the settings with `notepad .env` and put the ID in `DISCORD_SERVER_ID`.
4. Make the bot forget the channels of the old server:

   ```powershell
   Remove-Item data\projects.json, data\heading.json, data\threads.json
   ```

   Your chats stay in VS Code. Your presets and the people with access stay too, so check them with `/access list`.
5. Start the bot. It stops and shows a link. Someone who can manage the new server opens it and clicks **Authorize**. Then start the bot again.
6. Add your folders again with `/project add`. Their chats come back by themselves.
7. In the old server, remove the bot and delete its `start-here` channel and its 📁 and 💻 categories. This deletes the messages in them.

## If something goes wrong

| You see | Do |
|---|---|
| `running scripts is disabled on this system` | Use `npm.cmd` instead of `npm`, for example `npm.cmd start` |
| `code`, `node` or `git` is not recognized | Close PowerShell and open it again. If it stays, install the program again |
| `Fix these settings in .env` | The lines below it say which setting is missing or wrong |
| `Discord refused DISCORD_TOKEN` | Click **Reset Token** on the Bot page and put the new one in `.env` |
| `Turn on Message Content Intent` | Turn it on on the Bot page and save, then start again |
| `The bot is not in the server` | Someone who can manage the server opens the link below it |
| The link says the bot is private, or needs a code grant | Turn on **Public Bot** and turn off **Requires OAuth2 Code Grant** on the Bot page |
| `Not connected to VS Code: open VS Code` | Open VS Code. The bot connects by itself |
| ``the `code` command did not work`` | Update VS Code, then open PowerShell again |
| `The bot is already running on this PC` | It is open in another window. Use that one, or close it first |
| `This laptop does not accept your bot yet` | Its owner uses `/access give` for you again |
| `Your commands do not work on … yet, because its bot needs an update` | Update the bot of that laptop. Until then, type `/` and pick the command with the picture of its bot |
| `did not answer. Its bot is off, or it needs an update` | Start or update the bot of that laptop |
| `This channel is of another laptop` | Use the command in a chat, or in your own `start-here` |
| Your commands are gone | Click **Add them to yours** in your `start-here` |
| The bot is online but does not answer you | Check that `ALLOWED_USER_IDS` has your user ID and not the ID of the server |
