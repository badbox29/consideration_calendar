# Consideration Calendar

A calendar for noticing who asks how you're doing, and means it, before they need something from you.

- **Green check**: someone asked how you were, and meant it, before or without asking for anything.
- **Red X**: someone asked for a favor or needed something, with no concern for you.

Tap a button, add a comment if you like, and tap **OK**. The day takes that color and shape, or is split between the two if it has both. Counts show when there is more than one of a kind, and always on mixed days. The selected day's entries show below the calendar; tap one to edit or delete it. With a past day selected, the buttons add to that day. The **Year** view shows twelve months at once.

**Contacts** holds the people you record. Each has a name, a relationship and how they usually are with you, and a page with your history together: when they asked about you and when they only wanted something. **Settings → General → Track when I check in on people** adds your own check-ins to those pages. It is off to begin with, syncs with your account, and hides check-ins rather than deleting them when turned off. Naming someone on an entry is optional, and a new name is added to your contacts.

**Settings → Look** has eleven themes, each with light and dark versions, and switches for how mixed days and checks are drawn. The choices are saved per browser.

It is plain HTML, CSS and JavaScript with nothing to build. It works on its own in one browser. To sync across devices, add your own Cloudflare Worker and sign in with a token or Google.

## Files

```
├── index.html          Page and dialogs
├── css/styles.css      Themes and all styles
├── fonts/              Gabarito, served locally (SIL Open Font License)
├── js/
│   ├── theme.js        Themes and light/dark
│   ├── auth.js         Accounts: guest, token, Google. Request signing.
│   └── app.js          Calendar, local storage, encryption, sync
├── worker/worker.js    Cloudflare Worker (deployed separately)
└── README.md
```

## Setup

### 1. Publish the site

Push these files to a GitHub repository, then turn on **Settings → Pages** for the `main` branch, root folder. Any static host with HTTPS works.

### 2. Create the Worker

1. In the Cloudflare dashboard, create a Worker, replace its code with `worker/worker.js`, and deploy it.
2. Create a KV namespace.
3. In the Worker's settings, add these, then deploy again:

| Name | Type | Value |
|---|---|---|
| `CONSIDERATION_KV` | KV namespace binding | The namespace you created |
| `ALLOWED_ORIGINS` | Text variable | Your site's origin with no path, such as `https://you.github.io`. Separate several with commas. |
| `GOOGLE_CLIENT_ID` | Text variable | Only for Google sign-in |

### 3. Google sign-in (optional)

In Google Cloud Console, create an OAuth client ID of type **Web application**. Add your site's origin under **Authorized JavaScript origins**. No redirect URI is needed.

### 4. Connect the app

Open the site, choose **Settings → Set up sync**, and enter your Worker's address. The address is kept in that browser only. It isn't in the code, and it isn't part of the synced data.

Pick a token or Google, then choose a passphrase. On your other devices choose **Yes, load my account** and enter the same passphrase.

**Save your token and passphrase.** Without the token you can't reach a token account from a new device, and nobody can recover a forgotten passphrase.

## Updating

Replace the site's files with the new ones and reload the app on every device. Data from version 1 moves over by itself, and the Worker doesn't need to change. When you change a CSS or JavaScript file, raise the `?v=` number after its name in `index.html` so browsers fetch the new copy.

## Security

Entries, contacts and check-ins are encrypted in the browser before they sync. The Worker refuses anything that isn't encrypted.

- **Encryption.** Everything you record, including names, dates and types, is sealed with a random 256-bit key (AES-GCM). That key is sealed with one derived from your passphrase (PBKDF2-SHA256, 600,000 rounds). The passphrase is never stored or sent.
- **Token accounts.** The token stays on your devices. The Worker sees a fingerprint of it and a signing key derived from it.
- **Google accounts.** Google's ID token is checked once and not kept. The Worker then issues a random signing key, which **Sign out on all devices** cancels.
- **Requests** are signed, expire after five minutes, and are accepted only from `ALLOWED_ORIGINS`.

What someone with access to the Worker or its storage can see: account ids, when you sync, and roughly how much data you have. They could delete or replace the synced copy, but not read it.

What this doesn't protect against:

- **Someone using your unlocked device or browser profile.** Your data, the token and the data key are stored there unencrypted.
- **Other pages on the same origin.** Every GitHub Pages site under one `you.github.io` address shares browser storage. Use a custom domain if you host pages there that you don't trust.
- **Changed app code.** Anyone who can edit the published site could read what you type.
- **An old passphrase that leaked.** Changing it doesn't re-encrypt copies someone already took.

`HMAC_SALT` appears in both `js/auth.js` and `worker/worker.js`. It isn't a secret, but the two must match and must not change once you have accounts.
