# Kubb.tv for Stremio

A self-hosted Stremio add-on for browsing and searching Kubb.tv movies and series. It loads titles and episodes from Kubb.tv and offers in-app HLS playback where available. Each title also has an option to open it on Kubb.tv.

## Quick start

Requires Docker and Docker Compose.

```sh
git clone https://github.com/monkey8113/kubb-stremio.git
cd kubb-stremio
docker compose up --build -d
```

1. Open [the Configure page](http://127.0.0.1:17000/configure) on the Docker host.
2. Optionally enter a [TMDB API Read Access Token](https://www.themoviedb.org/settings/api) and prepare your install link.
3. Select **Install in Stremio**, or copy the manifest URL into Stremio's Add-ons screen.
4. Search for a title or open **Kubb.tv Movies** or **Kubb.tv Series** in Discover.

For Stremio on another device, put the service behind a trusted HTTPS reverse proxy. Point the proxy to `http://127.0.0.1:17000` on the Docker host and open your HTTPS hostname at `/configure`. The page builds the install link from the address you opened.

## Artwork and playback

Kubb.tv provides catalog posters. TMDB can supply artwork on detail pages and episode stills when the add-on can match the title and episode numbering. If individual stills are unavailable, the add-on uses the available series artwork.

You can set `TMDB_READ_TOKEN` in the Compose environment to provide artwork for default installs. `TMDB_LANGUAGE` defaults to `zh-TW` and can be set to `zh-CN`. Tokens entered on the Configure page are stored server-side in the `kubb-config` Docker volume. Configured install URLs contain a private configuration ID. Keep those URLs private.

The container starts Chromium when it needs to read the HLS playlist from Kubb.tv's player and closes it after five minutes without a stream lookup. Browsing and search do not start Chromium. Stremio fetches the video directly, so playback depends on the client device's access to that stream. **Kubb.tv in browser** opens the original player.

This product uses the TMDB API but is not endorsed or certified by TMDB.

## Shared title IDs

With a TMDB token configured, Kubb.tv links its own IDs to TMDB and IMDb. Verified matches in search can use a shared ID, which lets Kubb.tv and other compatible add-ons such as XiaobaoTV return sources on the same title page. Browse catalogs retain Kubb.tv IDs, and older Kubb.tv links still work.

Series use shared playback IDs only when episode numbering matches. IMDb episode IDs also require agreement with Cinemeta. Uncertain results retain Kubb.tv video IDs.
