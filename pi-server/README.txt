PITWALL SERVER FOR RASPBERRY PI  (Beta v1.2.6 pages)
====================================================

Runs Pitwall on the Pi: sign-in, roles (admin / editor / staff / customer),
the customer wall, support tickets, MyGeotab sync every 15 minutes,
resellers (workspaces + support view) and the update popup.
No outside packages - just Node.js. Data lives in data/store.json
(the Pi's nightly backup already copies it).

FIRST RUN
  Open http://<pi-address>:3000  ->  "Set up Pitwall"  ->  create your admin.
  That first admin is the Pitwall owner (sees the Resellers page).

USEFUL COMMANDS (on the Pi)
  sudo systemctl restart pitwall           restart
  journalctl -u pitwall -n 50              logs
  cd /opt/pitwall
  sudo -u pitwall node server.js list-users
  sudo -u pitwall node server.js reset-password <username> <new-password>
        (they choose their own password at next sign-in)

OPTIONAL: EMAIL FOR UPDATE POSTS (Resellers page)
  Add to /opt/pitwall/.env, then restart:
    RESEND_API_KEY=re_xxxxxxxx
    PITWALL_EMAIL_FROM=Pitwall <updates@stingrayproductions.com>
    PITWALL_PUBLIC_URL=https://pitwall.stingrayproductions.com
  Without it, the popup still works; "No email" is the option to pick.

STREAM DECK / SERVER HEALTH
  GET  /pitwall/app/api/system           (admin/editor) Pi CPU, temperature, memory,
                                          disk, network, pings, tunnel, version, update status
  POST /pitwall/app/api/system/control   (owner) {"action":"restart"|"update"|"sync-all"}
  Restart and "update now" need the one-time installer run again (it adds the
  pitwall-update-request watcher and Restart=always for the pitwall service):
    curl -fsSL https://raw.githubusercontent.com/DJBASSSUMMER/pitwall/main/pi-server/install-updates.sh | sudo bash

NOTES
  - MyGeotab passwords are stored encrypted (key in data/secret.key).
  - Starts empty: reconnect MyGeotab databases on the Data page and
    re-add your team, customers and resellers.
