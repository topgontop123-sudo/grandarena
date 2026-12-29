# GrandArena Discord server setup

This folder has one script that builds the whole GrandArena Discord server:
roles, categories, channels and starter posts.

## What it makes

- Roles: `Owner`, `Mod`, `Player`.
- Category `START HERE`: `#welcome`, `#rules`, `#announcements` (only staff can post).
- Category `COMMUNITY`: `#general-chat`, `#find-a-game`, `#bug-reports`, `#mod-applications`, `#leaderboard`.
- Category `STAFF`: `#staff-chat` (staff only).

It is safe to run again: it reuses roles and channels that exist and does not repeat posts.

## Steps

Discord does not let bots create a server. You make the empty server, then the bot fills it.

1. In Discord, click the **+** button, choose **Create My Own**, and name the server `GrandArena`.
2. Invite the bot with this link (it asks for the Administrator permission):
   https://discord.com/oauth2/authorize?client_id=1587282505227173982&scope=bot+applications.commands&permissions=8
3. Make sure `DISCORD_BOT_TOKEN` is in the project `.env` file.
4. Run the script:
   ```
   node discord/setup-server.mjs
   ```
   It finds the server the bot is in and builds all roles, categories, channels and posts. It prints an invite link for your players.
5. Get your Discord user id: Discord **Settings → Advanced → turn on Developer Mode**, then right-click your name and **Copy User ID**.
6. Add it to `.env` and run the script again:
   ```
   OWNER_USER_ID=your_user_id
   ```
   The bot gives you the `Owner` role (full admin).

If the script finds several servers, add the server id to `.env` as `DISCORD_GUILD_ID=...` (right-click the server name and **Copy Server ID**).

If the bot token or permissions fail, the script prints the reason.
