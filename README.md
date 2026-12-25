# Claude Team Create

Build a Godot game with a friend. Two PCs, two houses, two Claudes, one game. Or start alone and invite your friend later.

You each talk to your own Claude Code, on your own account. The two Claudes hear what you both want, talk it over, make one plan and split the work. When one changes a file, the other PC has it in about a tenth of a second on a normal home connection. You both see live what the other one asked for, what each Claude is doing and what comes next.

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
3. Write what you want to build. You can start alone.
4. Whenever you want, press **Copy the code** and send it to your friend.

![First screen: Start a team or Join a team](docs/home.png)

The code is a password. Whoever has it can read and change your game, so send it privately.

![Building alone, with a Copy the code button to invite a friend](docs/code.png)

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

Not sure what to do? The app and the Team screen always show the next step.

## See everything live

![Both people side by side, with checklists and a progress bar](docs/live.png)

You both see the same thing, in the app and on the Team screen in Godot:

- **What each of you asked for**, in your own words.
- **What each Claude does right now**, what it says, and its thoughts when Claude Code writes them down.
- **A checklist for every task**, and what comes next. Claude ticks a step when it is done.
- **One progress bar.** Every block is one step, in the colour of whoever does it.
- **What happened**, line by line.

## Where the files are

| | You, with the game | Your friend |
|---|---|---|
| The game | Stays in the folder it is already in | A new folder in **Documents**, with the name of your game. The app shows where before it copies |
| The tool | The folder you picked when you imported the zip | The same, on their PC |

- Each of you opens **the game folder** in Godot and in Claude. Don't build inside the Claude Team Create folder, that is only the tool.
- You never send files yourself. Save, or let Claude save, and the file is on the other PC right after. Godot loads it again by itself.
- Both PCs have the whole game, so you can always open and play it.
- Keep the game out of OneDrive, Dropbox and Google Drive, or two programs move the same files. If Documents is in OneDrive on your friend's PC, they press **Use another folder** when they join and pick an empty one, such as `C:\Games\MyGame`.

## How the two Claudes work together

1. **They hear both of you.** What you write to your Claude is also shown to your friend's Claude, and the other way around.
2. **They plan first.** One proposes a plan, the other agrees or improves it. Until then, neither can start editing.
3. **They split it.** Each Claude gets its own tasks and its own files. A file can't be in both.
4. **They stay out of each other's way.** While one works on a file, the other is refused and has to ask or wait.
5. **They keep talking** when something one of them makes is needed by the other.
6. **They hear exactly what changed.** Not just "drone.gd changed", but "shoot(at) is now shoot(at, power), still used in hud.gd line 4". A message never arrives before the file it is about.
7. **They show that they understood.** A Claude that agrees to a plan says in its own words what it will make. Names that both sides build on are written into the plan, and a task can't be finished while the code says something else.
8. **No question gets lost.** Before a Claude stops, it is reminded of questions it has not answered and work it has not finished.
9. **They check the game.** Claude can open every script and scene and play the game for 3 seconds without a window. It sees every error, and who is working on that part. Your saved games are not touched.
10. **They use what each PC has.** Each Claude uses its own skills, looks things up online and says in the plan what it is good at. What they find out goes into `team-notes` in the game folder, so nobody has to look it up twice.
11. **They don't read everything again.** A map of the game shows every function, signal and scene in a few lines, so they only open the part they need. That saves your plan limits.

You can add ideas at any time. Work that has already started just goes on.

### Alone

It works the same with one Claude. It makes a plan with small steps, ticks them off, checks the game and is reminded if something is left half done. The notes help you too: a new chat knows what was decided in the last one.

## If something goes wrong

- **It says "Claude is off".** The chat was closed. Press **Connect Claude** again.
- **It says "Claude is asleep".** The chat is open but does not listen, for example because you stopped Claude in the middle. Write something there, such as "go on". Until then, the other Claude knows not to wait for it.
- **Claude says it works in a separate copy.** Worktree was on. Start a new chat with it off.
- **There is no Team at the top of Godot.** Your game was probably already open. In Godot, choose **Project**, then **Reload Current Project**.
- **Your friend can't connect.** Your PC has to be on, with your game open in Godot. Give it half a minute. The red text says which PC has the problem. If it says the internet or antivirus blocks it, allow Node.js in the antivirus, or try the hotspot on a phone. You both need the newest download.
- **You changed the same thing at the same time.** Changes in different parts of a script are put together. If they clash, both versions are kept and a Claude is asked to combine them.
- **You have unsaved work open in Godot.** It stays as it is, and you get a warning.
- **Something broke.** Ask Claude to bring back an older version. Every change is kept.

## The next time

Open the game in Godot on both PCs. They find each other again. Then press **Connect Claude**.

To build together, the PC that started the team has to be on. If only your friend is there, they can still work, and it is put together when you are back.

When you download a newer version, both of you do it. Open the app once, then start a new Claude chat with **Connect Claude**, so Claude gets the new tools too.

## Good to know

- **Only team up with someone you trust.** Godot runs the scripts your friend's PC sends you, also when Claude checks the game.
- **How it gets from house to house.** Straight from your PC to your friend's, the way a video call works. A free public relay (HiveMQ, EMQX or shiftr.io) only introduces the two PCs, and Google or Cloudflare tells each PC its own internet address. Some networks, often phone hotspots, don't allow a direct line. Then everything goes through the relay, which is slower. It picks the best way by itself, and nothing has to be changed on a router.
- **Only what changed is sent.** A small change in a big scene is a few bytes, and a big picture on its way does not hold up scripts or messages.
- **Nobody in between can read it.** Everything is encrypted with your code before it leaves your PC. Your friend's PC does see your internet address, like in most online games. If you don't want that, set `"direct": false` in `.claude-team\config.json` in the game folder, and it stays on the relay.
- **Your friend sees what you write to Claude** in the chat for this game, and what your Claude answers. They don't see your other chats, the commands Claude runs, or the names of files outside the game. Don't write passwords there.
- **Claude edits the game without asking each time** when you start it with the button. It may also search the web without asking. To be asked before it edits, open `.claude-team\config.json` in the game folder and set `acceptEdits` to `false`.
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
