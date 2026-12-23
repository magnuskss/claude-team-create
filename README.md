# Claude Team Create

Two people, two PCs, two Claudes, one Godot game.

It works a bit like Team Create in Roblox. When one Claude changes a script, the other PC has it almost at once. The two Claudes write to each other, split the work, and stay out of each other's files. You tell them what to build and watch it happen in Godot.

![The Team screen in Godot, with both Claudes working](docs/godot.png)

## What you need

On **both** PCs:

- Windows 10 or 11
- [Godot 4.7](https://godotengine.org/download/windows/)
- [Claude Code](https://code.claude.com/docs/en/setup), with a Claude account for each PC

It also needs Node.js and Git. If they are missing, the app offers to install them.

## Set it up

Decide which PC has the game on it. That one is **PC 1**. The other is **PC 2**.

### On PC 1, the one with the game

1. On this page, press the green **Code** button, then **Download ZIP**.
2. Right-click the zip and choose **Extract All**. Put the folder somewhere it can stay, like `C:\claude-team`.
3. Open the folder and double-click **Claude Team Create**. If Windows warns you about the file, that is because it came from the internet. Choose **More info**, then **Run anyway**.
4. Press **Start a team** and pick your game.
5. If Windows asks whether Node.js may use the network, allow it.
6. Press **Copy the code** and send it to the person at PC 2.

![First screen: Start a team or Join a team](docs/home.png)

![The code for the other PC, with a big Copy the code button](docs/code.png)

Treat the code like a password. Anyone who has it can read and change your game.

### On PC 2

1. Get the app the same way: download the zip here, extract it, and double-click **Claude Team Create**. You can also press **Make a copy of this app** on PC 1 and send that file over.
2. Press **Join a team**.
3. Paste the code, press **Next**, then **Join the team**.

The game is copied to PC 2. You don't need to move it yourself.

### On both PCs

1. Press **Start Claude**. A window opens. The first time, Claude may ask you to sign in and whether you trust the folder.
2. Press **Open Godot**, and click **Team** at the top.

### Then, on either PC

Write what you want and press **Start building**. The Claudes agree on who does what.

![Both PCs connected, and a box to write what to build](docs/goal.png)

Not sure what to do next? Look at the green sign. It always shows the next step, in the app and in Godot.

## The next time you play

PC 1 has to be on. Open the game in Godot on both PCs and they find each other again. Then press **Start Claude** on each.

## If the other PC won't connect

Open **The other PC does not connect** under the code on PC 1. The usual reasons:

- **Windows is blocking it.** Press **Allow it in Windows** and say yes.
- **You are in different houses.** Install [Tailscale](https://tailscale.com/download/windows) on both PCs, in the same Tailscale network. Then copy the code again and join with the new one.
- **PC 1 is off or asleep.** Wake it up. PC 2 keeps trying by itself.

## What if they both change the same thing?

- While one Claude works on a file, the other has to wait or ask. It gets told when the file is free.
- If two changes land in different parts of a script, they are put together for you.
- If they clash, nothing is thrown away. One version stays in the game, the other is saved, and its Claude is asked to combine them.
- Have unsaved work open in Godot? It stays as it is, and you get a warning.
- Something broke? Ask Claude to bring back an older version. Every change is kept.

## Good to know

- **Only team up with someone you trust.** Godot runs the scripts the other PC sends you.
- **Claude edits files in the game without asking you each time** when you start it with the button. To be asked first, open `.claude-team\config.json` in the game folder and set `acceptEdits` to `false`.
- **They can't chat your plan away.** After 25 wake-ups from the other Claude, each one waits until you write something.
- **If you use Git for your game,** commit and push from one PC only, and leave `.mcp.json` out. It is made for one PC.
- Not shared: `.git`, `.godot`, `.claude`, `.mcp.json`, anything in your `.gitignore`, and files over 100 MB.

## How far along is this?

It is new. The sharing, the messages and the Godot screen are tested with two copies of a game on one PC, and with the real Claude Code program running on scripted answers. It has not had a long run on two separate PCs yet, so try it on a copy of your game first. It was tested with Godot 4.7.2.

This is a hobby project and is not made by Anthropic, Godot or Roblox.

## For developers

Plain Node.js with no packages to install. PC 1 runs a small hub that decides which version of a file counts. Each PC runs a service that watches the game folder and talks to Claude Code through MCP and hooks, and to Godot through the plugin in `addons/claude_team`. The link between the PCs is encrypted with the secret in the code.

| Command | What it does |
|---|---|
| `node team.mjs` | Lists all commands |
| `node --test` | Runs two full team members against each other |
| `node test\claude-code.check.mjs <claude.exe>` | Runs two real Claude Code programs on scripted answers, without using a plan |

The log is in `.claude-team\daemon.log` in the game folder.
