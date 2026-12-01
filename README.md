# LifeInvader Ads Manager

A full-stack web application designed to streamline the creation, management, and formatting of manual advertisements for the LifeInvader platform.

## Run locally

Use Node.js 24.14 or newer. From the project root:

```sh
npm ci
npm ci --prefix auth-server
npm run dev
```

Open http://localhost:3000. The authentication server runs on port 4032. On
first startup it copies the bundled item, template, policy, and configuration
files into `auth-server/data`, so a remote data sync is not needed to get started.
Existing data files are preserved on subsequent starts.

On Windows, the easiest way to run the app is the desktop launcher:

1. Double-click **build-launcher.bat** once. It creates `LifeInvader.exe` in the
   project folder using the C# compiler built into Windows (nothing to install).
2. Double-click **LifeInvader.exe**. A loading screen shows each startup step
   (dependency install and build on first launch), then the app opens in your
   browser and the launcher moves to the system tray. No console window is shown.

Right-click the tray icon to open the app, see its status, restart the servers,
view logs (`logs/launcher.log`), or quit. Left-click opens the app. Starting
`LifeInvader.exe` again while it's running just opens the app, and if the
servers are already running from another window it reuses them. If startup
fails, the loading screen shows the error with Retry and View Logs buttons.
Quitting, or ending the launcher in Task Manager, also stops both servers.
Re-run **build-launcher.bat** after changing `scripts/launcher/Launcher.cs`.

**start-app.bat** remains as a console fallback: it does the same startup in a
console window; keep it open and press Ctrl+C to stop both servers. The first launch builds
the app; later launches reuse the build until source files or build configuration
change.

For use alongside a game, use this launcher instead of `npm run dev`. The app
pauses chat, sync-status checks, and UI timers when its tab is hidden or Chrome
loses focus, then refreshes when you return. A session check runs every five
minutes in the background to keep the login active. Idle badges and category
warnings are static, and large background blurs are disabled to reduce GPU work.

The Cars section accepts both old and new vehicle names. Ads use the updated
name from the spreadsheet's `Car Name Changed` tab, including the vehicle in
the Trading For field. Data syncs refresh these mappings; the bundled
`car_name_changes.json` also supports an existing cache without the mapping.

To verify the frontend, run `npm run lint --workspace web` and `npm run build`.
Run `npm test` to verify car name mappings and clothing imports, including sets.
Discord notifications are optional: set the `DISCORD_WEBHOOK` environment variable
for the authentication server to enable them.

## 🚀 Features

### Core Application
- **Automated Ad Formatting**: Intelligent generation of ad copy with automatic pluralization, prefix/suffix matching, and clean formatting.
- **Transaction Preview**: Real-time preview of the advertisement before copying.
- **Quick Copy**: One-click "Copy AD" functionality to quickly paste into the game/platform.
- **Data Syncing**: Built-in scripts (`npm run sync`, `npm run refresh`) to pull and parse item data from CSV/Excel sources.

### User & Session Management
- **Pin-Based Authentication**: Secure login system using PIN codes.
- **Role-Based Access**: Support for different user roles and permissions.
- **Persistent Sessions**: Secure session management with local storage and cookie support.
- **IP Rate Limiting**: Built-in 6-hour cooldowns for registration to prevent abuse.

### Productivity Tools
- **Cloud Notes**: A built-in scratchpad for recurring ads, notes, and reminders that auto-saves as you type and syncs across devices per account.
- **User Preferences**: Customizable preferences including a sleek Dark Mode UI.
- **PDF Generation**: Support for generating PDF reports or exports directly from the web app.

### Deployment & Infrastructure
- **Automated Server Setup**: Includes a `setup_ubuntu.sh` script to automatically configure an Ubuntu VPS with Nginx, PM2, and SSL (Certbot).
- **CI/CD Integration**: Fully configured GitHub Actions workflow (`deploy.yml`) for automated deployment on `git push`.
- **Discord Integration**: Webhook integration to log important server events directly to a Discord channel.

## 🛠️ Tech Stack

**Frontend (Web)**
- Next.js 16 (App Router)
- React 19
- Tailwind CSS v4
- Fira Sans & Fira Code typography

**Backend (Auth API)**
- Node.js
- JSON-based lightweight storage (`users.json`, `sessions.json`, `notes.json`, etc.)
- PM2 Process Manager

## 📖 Deployment Instructions

To deploy this application to an Ubuntu server:
1. Ensure your domain's DNS A Record points to your server's IP address.
2. Clone the repository on your server.
3. Run the setup script: `sudo bash setup_ubuntu.sh`.
4. The script will automatically install dependencies, build the Next.js app, configure Nginx, and secure it with Let's Encrypt SSL.
5. Future updates can be deployed simply by pushing to the `main` branch on GitHub.
