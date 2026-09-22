/**
 * PM2 process definition for the preview app.
 *
 * ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────
 *
 * The deploy used to end with `pm2 restart uxm-preview`, which addresses an app
 * that must ALREADY be registered. When it is not, that errors — under `set -e`,
 * and *after* the step that has already deleted dist, package.json and
 * node_modules. So a deploy could remove the app's files and then fail to start
 * anything, with no way back.
 *
 * That was not hypothetical. On 2026-09-21 `pm2 list` was found empty and
 * preview.uxmethods.org had been returning 502 for roughly five weeks — with
 * `pm2 startup` correctly configured and a valid dump.pm2 on disk. A startup unit
 * only fires at boot, and the droplet had not rebooted in 42 weeks, so nothing
 * ever restored the list. Supervision restarts a process that dies; it does
 * nothing about one that was never started.
 *
 * `pm2 startOrRestart ecosystem.config.cjs` is idempotent — it starts the app when
 * absent and restarts it when present — so the next deploy would have repaired
 * that on its own.
 *
 * ── AND WHY IT IS WORTH HAVING BEYOND THAT ──────────────────────────────────
 *
 * It puts the app's name, entry point, mode and port under version control.
 * Previously they existed only inside PM2's dump.pm2 — a file nobody reads, which
 * was seven months stale by the time it was needed.
 *
 * ── .cjs, NOT .js ───────────────────────────────────────────────────────────
 *
 * package.json here is `"type": "module"`, so a plain .js file would be parsed as
 * ESM and `module.exports` would throw. PM2 config is CommonJS.
 *
 * ── NO SECRETS HERE ─────────────────────────────────────────────────────────
 *
 * SANITY_API_READ_TOKEN and KG_AUTH are exported by the deploy workflow from
 * GitHub secrets immediately before it calls PM2, and `--update-env` picks them up
 * from the shell. They must never be committed to this file.
 */
module.exports = {
  apps: [
    {
      name: "uxm-preview",

      // Relative to `cwd` below. Astro's Node adapter emits this entry point;
      // it also reads dist/client from the working directory, which is why cwd
      // is set rather than left to PM2's default.
      script: "./dist/server/entry.mjs",
      cwd: __dirname,

      // Single process. This is a 1-vCPU / 512 MB droplet already running four
      // sites; cluster mode would multiply an ~80 MB footprint for no benefit on
      // a preview host.
      exec_mode: "fork",
      instances: 1,

      /**
       * ── THIS BLOCK REPLACES THE APP'S STORED ENV, IT DOES NOT ADD TO IT ────
       *
       * Which is the one genuinely risky part of moving from `restart` to
       * `startOrRestart`, and it is easy to miss. `pm2 restart --update-env`
       * MERGES the shell's variables into whatever the app already had, so vars
       * set when the app was first started by hand survived every deploy without
       * ever appearing in this repo. Pointing PM2 at a config file makes that
       * file authoritative — anything omitted here is simply gone.
       *
       * Read off the running process on 2026-09-21 before the switch, so the
       * three below are not a guess. Omitting them would have started the app
       * with no project, no dataset and visual editing off, which would look like
       * a Sanity problem rather than a deploy one.
       *
       * Secrets stay OUT: SANITY_API_READ_TOKEN and KG_AUTH are exported from
       * GitHub secrets by the workflow immediately before it calls PM2, and
       * `--update-env` picks them up from the shell.
       */
      env: {
        NODE_ENV: "production",

        // Neither is secret — both are compiled into the client bundle and are
        // readable by anyone who views source.
        SANITY_PROJECT_ID: "4g5tw1k0",
        SANITY_DATASET: "production",

        // This is what makes the preview host a preview host.
        PUBLIC_SANITY_VISUAL_EDITING_ENABLED: "true",

        // nginx proxies to 127.0.0.1:8080 — see the preview.uxmethods.org server
        // block. Binding the loopback explicitly rather than relying on the
        // adapter's default keeps both ends of that contract written down.
        //
        // PORT 8080 IS TAKEN BY THIS APP. andyfitzgeraldconsulting.com's preview
        // reserves 8081 for when it gains an SSR build on the same droplet.
        HOST: "127.0.0.1",
        PORT: 8080,
      },
    },
  ],
};
