"""Tests of fetch.py's download guard (stdlib only): a redirect is followed only to HTTPS on Beeper's download host.

usage: python3 -I -m unittest discover -s server -p 'test_*.py'   (from the repository root; offline)
"""
import http.server
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

import fetch


class RedirectTarget(unittest.TestCase):
    def test_only_https_on_the_download_host(self):
        ok = "https://beeper-desktop.download.beeper.com/builds/beeper-server-4.3.352-linux-x64.tar.gz"
        self.assertTrue(fetch.redirect_allowed(ok))
        self.assertTrue(fetch.redirect_allowed("https://beeper-desktop.download.beeper.com:443/other"))
        for bad in (
            "http://beeper-desktop.download.beeper.com/builds/x.tar.gz",
            "https://evil.example/builds/x.tar.gz",
            "https://beeper-desktop.download.beeper.com.evil.example/x",
            "https://user:pw@beeper-desktop.download.beeper.com/x",
            "https://beeper-desktop.download.beeper.com:8443/x",
            "ftp://beeper-desktop.download.beeper.com/x",
            "file:///etc/passwd",
        ):
            self.assertFalse(fetch.redirect_allowed(bad), bad)


class Redirector(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(302)
        self.send_header("Location", "http://evil.example/beeper-server.tar.gz")
        self.end_headers()

    def log_message(self, *args):
        pass


class DownloadRefusesRedirects(unittest.TestCase):
    def test_a_redirect_elsewhere_stops_the_build(self):
        server = http.server.HTTPServer(("127.0.0.1", 0), Redirector)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as tmp, mock.patch("fetch.fail", side_effect=SystemExit) as failed:
                with self.assertRaises(SystemExit):
                    fetch.download(f"http://127.0.0.1:{server.server_port}/builds/x.tar.gz", Path(tmp) / "x")
                self.assertIn("refused", failed.call_args[0][0])
                self.assertIn("evil.example", failed.call_args[0][0])
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
