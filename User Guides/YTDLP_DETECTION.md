# YT-DLP Detection - Technical Reference
How the Plugin Finds yt-dlp

For developer reference.

---

## Detection Process

The plugin checks 14 locations in this order:

### Search Locations

1. Plugin folder: __dirname\yt-dlp.exe
2. Plugin Bin folder: __dirname\Bin\yt-dlp.exe
3. Scoop shims: %USERPROFILE%\scoop\shims\yt-dlp.exe
4. Scoop apps: %USERPROFILE%\scoop\apps\yt-dlp\current\yt-dlp.exe
5. WinGet: %LOCALAPPDATA%\Microsoft\WinGet\Links\yt-dlp.exe
6. Chocolatey: %ProgramData%\chocolatey\bin\yt-dlp.exe
7-9. Python pip (versions 3.10-3.12): %LOCALAPPDATA%\Programs\Python\Python3XX\Scripts\yt-dlp.exe
10. macOS/Linux: /usr/local/bin/yt-dlp
11. macOS/Linux: /usr/bin/yt-dlp
12. macOS/Linux: /opt/homebrew/bin/yt-dlp
13. System PATH: yt-dlp command

### Detection Logic

For each path:
1. Check if file exists
2. Execute: yt-dlp --version (10 second timeout)
3. If successful, save path and return true

If all paths fail:
1. Try yt-dlp command from PATH
2. If fails, return false and show warning banner

---

## Usage in Downloads

Once detected, yt-dlp is called with:

```
yt-dlp --no-playlist -f [format] -o [output] --newline [URL]
```

Optional arguments:
- --cookies [path] (if cookies enabled)
- --ffmpeg-location [path] (if FFmpeg detected)

Progress is monitored via stdout parsing.

---

## Customization

### Add Custom Search Paths

Edit the possiblePaths array in checkYtDlp() function to add custom locations.

### Bundle yt-dlp with Plugin

Place yt-dlp.exe in plugin root or Bin/ folder.

Pros:
- Zero user setup
- Always works
- Portable

Cons:
- Larger plugin size (approximately 10MB)
- Manual updates required
- License considerations

---

## Error Handling

### Warning Banner

Shown when yt-dlp not found:
```
⚠️ yt-dlp not found. Install from: [GitHub link]
```

### Download Failure

If user attempts download without yt-dlp:
```
Error: yt-dlp not installed
```

---

## Detection Timing

- Checked on plugin startup
- Checked before first download
- Cached in ytDlpPath variable
- Re-checked if download fails

Detection time: Approximately 500ms

---

## Best Practices

### For Distribution
1. Document all supported installation methods
2. Provide direct download option
3. Consider bundling for simplicity
4. Show clear setup instructions
5. Link to detailed installation guide

### For Users
1. Recommend package managers (automatic PATH)
2. Fallback: Place in plugin folder (no PATH needed)
3. Test with: yt-dlp --version
4. Restart Eagle after installation

---

## Related Files

- script.js (line 928): Detection function
- script.js (line 2422): Usage in downloads
- YT-DLP_SETUP.md: User installation guide
- README.md: Requirements section

---

The detection system is designed to find yt-dlp in all common installation locations without requiring user configuration.
