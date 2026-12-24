# Claude Team Create

Build a Godot game with a friend. Two PCs, two houses, two Claudes, one game.

You each talk to your own Claude Code, on your own account. The two Claudes hear what you both want, talk it over, make one plan and split the work. When one changes a file, the other PC has it in about a quarter of a second.

![The Team screen in Godot, with both Claudes working](docs/godot.png)

## What you need

On **both** PCs:

- Windows 10 or 11
- [Godot 4.7 or newer](https://godotengine.org/download/windows/)
- The [Claude app](https://claude.com/download) or [Claude Code](https://code.claude.com/docs/en/setup), each with your own Claude account
- [Node.js](https://nodejs.org/en/download)

Git is also needed. If it is missing, the app offers to install it.

You don't have to be on the same internet, and you don't have to change your router.

## Get it into Godot

Both of you do this once.

1. On this page, press the green **Code** button, then **Download ZIP**. Don't unzip it.
2. Open Godot. In the list of projects, press **Import** and pick the zip.
3. Choose an empty folder where it can stay, and press **Import** again.
4. The project **Claude Team Create** opens with a **Team** screen. Press **Get started**.

![Claude Team Create open in Godot, with a Get started button](docs/start.png)

This project is only the tool. Your game stays its own project.

## Set it up

One of you has the game, or makes a new empty project in Godot. That is **you** below. The other one is **your friend**.

### You, with the game

1. Press **Get started**, then **Start a team**, and pick your game.
2. Connect your Claude, as shown below.
3. Press **Copy the code** and send it to your friend.

![First screen: Start a team or Join a team](docs/home.png)

The code is a password. Whoever has it can read and change your game, so send it privately.

![The code for your friend, with a big Copy the code button](docs/code.png)

### Your friend

1. Press **Get started**, then **Join a team**.
2. Paste the code, press **Next**, then **Join the team**.
3. Connect your Claude, as shown below.

The game is copied over by itself. When the cable between the two houses lights up, you are connected.

If Windows asks whether Node.js may use the network, you can say yes or no. Yes makes it faster when you are in the same house.

### Connect your Claude

1. Press **Connect Claude**. The Claude app opens on your game.
2. Say yes when it asks about the folder. If you see a **Worktree** switch, keep it off.
3. A message is already written. Send it.

![The Connect Claude button](docs/claude.png)

The light in your window changes to **Claude is ready**. From then on, that chat is part of the team. Other chats in the Claude app are not.

You can also do it by hand: start a new chat in the **Code** tab, choose your game's folder, and send a message.

### Both of you

1. Press **Open Godot**. Your game opens. Click **Team** at the top.
2. Write what you want to make and press **Start building**. You can both do this.

![Both PCs connected, and a box to write what to build](docs/goal.png)

Not sure what to do? The app and the Team screen always show the next step.

## How the two Claudes work together

1. **They hear both of you.** What you write to your Claude is also shown to your friend's Claude, and the other way around.
2. **They plan first.** One proposes a plan, the other agrees or improves it. Until then, neither can start editing.
3. **They split it.** Each Claude gets its own tasks and its own files. A file can't be in both.
4. **They stay out of each other's way.** While one works on a file, the other is refused and has to ask or wait.
5. **They keep talking** when something one of them makes is needed by the other.

You can add ideas at any time. Work that has already started just goes on.

## If something goes wrong

- **It says "Claude is off".** The chat was closed. Press **Connect Claude** again.
- **Claude says it works in a separate copy.** Worktree was on. Start a new chat with it off.
- **There is no Team at the top of Godot.** Your game was probably already open. In Godot, choose **Project**, then **Reload Current Project**.
- **Your friend can't connect.** Your PC has to be on, with your game open in Godot. Give it half a minute. The red text says which PC has the problem. If it says the internet or antivirus blocks it, allow Node.js in the antivirus, or try the hotspot on a phone. You both need the newest download.
- **You changed the same thing at the same time.** Changes in different parts of a script are put together. If they clash, both versions are kept and a Claude is asked to combine them.
- **You have unsaved work open in Godot.** It stays as it is, and you get a warning.
- **Something broke.** Ask Claude to bring back an older version. Every change is kept.

## The next time

Open the game in Godot on both PCs. They find each other again. Then press **Connect Claude**.

The PC that started the team has to be on. If only your friend is there, they can still work, and it is put together when you are back.

## Good to know

- **Only team up with someone you trust.** Godot runs the scripts your friend's PC sends you.
- **How it gets from house to house.** Straight from your PC to your friend's, the way a video call works. A free public relay (HiveMQ, EMQX or shiftr.io) only introduces the two PCs, and Google or Cloudflare tells each PC its own internet address. Some networks, often phone hotspots, don't allow a direct line. Then everything goes through the relay, which is slower. It picks the best way by itself, and nothing has to be changed on a router.
- **Nobody in between can read it.** Everything is encrypted with your code before it leaves your PC. Your friend's PC does see your internet address, like in most online games. If you don't want that, set `"direct": false` in `.claude-team\config.json` in the game folder, and it stays on the relay.
- **Claude edits the game without asking each time** when you start it with the button. To be asked first, open `.claude-team\config.json` in the game folder and set `acceptEdits` to `false`.
- **They can't burn through your plan by chatting.** After 25 wake-ups from the other Claude, yours waits until you write something.
- **If you use Git for your game,** commit and push from one PC only, and leave `.mcp.json` out.
- **Not shared:** `.git`, `.godot`, `.claude`, `.mcp.json`, anything in your `.gitignore`, and files over 100 MB.

## How far along is this?

It is new. Two PCs in two homes have connected through a relay. The direct line, the teamwork with the real Claude Code program on scripted answers, and the Team screen in Godot 4.7.2 and 4.8 have only been tested on one PC so far, so start with a copy of your game.

This is a hobby project. It is not made by Anthropic, Godot, HiveMQ, EMQX or shiftr.io.

## For developers

Plain Node.js with no packages to install. The PC that starts the team runs a small hub that decides which version of a file counts. Each PC runs a service that watches the game folder and talks to Claude Code through MCP and hooks, and to Godot through the plugin in `addons/claude_team`.

The link is TLS with a key from the join code. Between two homes it runs over UDP hole punching ([lib/direct.mjs](lib/direct.mjs)), or inside sealed MQTT packets when that is not possible ([lib/relay.mjs](lib/relay.mjs)). To use your own MQTT broker, set `relays` in `.claude-team\config.json` on both PCs, for example `["mqtts://broker.example.com:8883"]`.

| Command | What it does |
|---|---|
| `node team.mjs` | Lists all commands |
| `node --test` | Runs two full team members against each other |
| `node test\claude-code.check.mjs <claude.exe>` | Runs two real Claude Code programs on scripted answers, without using a plan |
| `node art\font.mjs` | Draws the pixel font again |

The log is in `.claude-team\daemon.log` in the game folder.
