# MSC Adams Extension for Visual Studio Code

![Visual Studio Marketplace Installs](https://badgen.net/vs-marketplace/i/savvyanalyst.msc-adams)
![Visual Studio Marketplace Rating](https://badgen.net/vs-marketplace/rating/savvyanalyst.msc-adams)
![Visual Studio Marketplace Version](https://badgen.net/vs-marketplace/v/savvyanalyst.msc-adams)


# Table of Contents
- [MSC Adams Extension for Visual Studio Code](#msc-adams-extension-for-visual-studio-code)
- [Table of Contents](#table-of-contents)
- [Features](#features)
  - [Syntax highlighting](#syntax-highlighting)
  - [Adams View Command Language Intellisense](#adams-view-command-language-intellisense)
  - [Intellisense support for Adams View Python Interface](#intellisense-support-for-adams-view-python-interface)
  - [Debugging python scripts in Adams View](#debugging-python-scripts-in-adams-view)
    - [Steps to debug a python script in Adams View](#steps-to-debug-a-python-script-in-adams-view)
  - [Run in Adams View](#run-in-adams-view)
    - [Run selection in Adams View (*works for both CMD and Python files*)](#run-selection-in-adams-view-works-for-both-cmd-and-python-files)
    - [Run File in Adams View (*works for both CMD and Python files*)](#run-file-in-adams-view-works-for-both-cmd-and-python-files)
  - [Open Adams View From Explorer](#open-adams-view-from-explorer)
  - [Run and Debug in Adams Solver](#run-and-debug-in-adams-solver)
    - [Run in Adams Solver](#run-in-adams-solver)
    - [Debug in Adams Solver](#debug-in-adams-solver)
      - [Steps to debug a solver subroutine](#steps-to-debug-a-solver-subroutine)
  - [Snippets](#snippets)
  - [CMD Linter](#cmd-linter)
    - [Macro Scanning](#macro-scanning)
  - [Code Navigation](#code-navigation)
- [Extension Settings](#extension-settings)
  - [CMD Linter Settings](#cmd-linter-settings)
  - [Customizing Syntax Colors](#customizing-syntax-colors)
  - [Run In Adams: Substitute Params](#run-in-adams-substitute-params)
  - [Run In Adams: Substitute $\_self](#run-in-adams-substitute-_self)
- [Requirements](#requirements)
- [Known Issues](#known-issues)
  - [Attaching the Debugger to Adams View does not work in version 2023](#attaching-the-debugger-to-adams-view-does-not-work-in-version-2023)
  - [Equal Sign In A String On A Continuation Line](#equal-sign-in-a-string-on-a-continuation-line)
- [Contributing](#contributing)
  - [Running the Adams suite](#running-the-adams-suite)
- [Support](#support)

# Features
## Syntax highlighting
Full syntax highlighting for `.cmd`, `.mac`, `.adm`, and `.acf` files.

| Dark | Light |
|---|---|
| ![Syntax highlighting dark theme](https://github.com/bthornton191/adams_vscode/raw/HEAD/doc/syntax_highlighting.png) | ![Syntax highlighting light theme](https://github.com/bthornton191/adams_vscode/raw/HEAD/doc/syntax_highlighting-light.png) |

## Adams View Command Language Intellisense
- Autocomplete for Adams commands and functions
- Inline documentation on hover for commands, functions, and user macros

![Adams CMD autocomplete and hover documentation](https://github.com/bthornton191/adams_vscode/raw/HEAD/doc/cmd_autocomplete.gif)


## Intellisense support for Adams View Python Interface
- Autocomplete for the Adams Python API
- Inline documentation and type hints on hover

![Adams Python autocomplete](https://github.com/bthornton191/adams_vscode/raw/HEAD/doc/python_autocomplete.gif)

## Debugging python scripts in Adams View
You can debug python scripts in Adams View using the [Python Extension](https://marketplace.visualstudio.com/items?itemName=ms-python.python). This extension provides a convenient button to attach the debugger to an existing Adams View process. 

> **Note:** Debugging ***is supported*** in Adams Car too! See 
> [Debugger not breaking when attached to Adams Car](https://github.com/bthornton191/adams_vscode/issues/9#issuecomment-2332435544) 
> if you are having trouble getting the debugger to break in Adams Car.

### Steps to debug a python script in Adams View
1. Open an Adams View session
2. Open the python script you want to debug in Visual Studio Code
3. Click the **Debug Python Script in Adams** button in the top right of the editor
   - Note: If you have multiple Adams View sessions open, you will be prompted to select one
4. Set breakpoints in the python script
5. In the Adams View session, import the python script
6. The python script will break at the breakpoints.

![debugging a python script in adams](https://github.com/bthornton191/adams_vscode/raw/HEAD/doc/debug_adams.gif)


## Run in Adams View

> **Important:** The command server must be running for these features to work. The demos below show how to
> start the command server.

> **Tip:** Add `command_server start` to your startup macro (*aviewAS.cmd* or *aview.cmd*) to automatically 
> start the command server when Adams View is opened. This will allow you to run python scripts in  
> Adams View without having to manually start the command server.

### Run selection in Adams View (*works for both CMD and Python files*)
![Run CMD Selection in Adams View](https://github.com/bthornton191/adams_vscode/raw/HEAD/doc/run_selection_in_adams.gif)

### Run File in Adams View (*works for both CMD and Python files*)
![Run CMD File in Adams View](https://github.com/bthornton191/adams_vscode/raw/HEAD/doc/run_file_in_adams.gif)

> **Note:** For python files, the button is located within the existing python run button stack.
> ![Run Python file in Adams View](https://github.com/bthornton191/adams_vscode/raw/HEAD/doc/run_python_file_in_adams.png)

## Open Adams View From Explorer
* Open Adams View in a directory from the Explorer by right clicking and selecting **Open View**
  ![Example of opening adams view in a directory](https://github.com/bthornton191/adams_vscode/raw/HEAD/doc/open_vscode_in_folder.gif)

* Open a .cmd model file in Adams View from the Explorer by right clicking and selecting **Open In View**
  ![Example of opening adams view in a directory](https://github.com/bthornton191/adams_vscode/raw/HEAD/doc/open_in_view.gif)

## Run and Debug in Adams Solver

Right-click an `.acf` file in the Explorer to run it through the standalone Adams Solver, or to
launch it under the debugger and step through your compiled user subroutines.

> **Note:** These features are **Windows-only** and require the `msc-adams.adamsLaunchCommand`
> setting to point at your `mdi.bat`. The `.adm` and any user subroutine `.dll` referenced by the
> `.acf` must be in the same directory as the `.acf`.

### Run in Adams Solver
Right-click an `.acf` file → **Run in Adams Solver**. This launches
`mdi.bat ru-s <acf>` in a visible Adams terminal so you can watch the solver output and
inspect it after the run completes.

### Debug in Adams Solver
Right-click an `.acf` file → **Debug in Adams Solver**. This launches the solver through Adams' own
debug path in a hidden Adams terminal (so Adams sets up the full environment — PATH, license, memory
model), starts the solver **paused** before the simulation runs, attaches the native (C/C++)
debugger to the paused process, then releases it. Because the solver is held paused, the debugger
attaches reliably (no race), and breakpoints in your user subroutine source (GFOSUB, VFOSUB, SFOSUB,
etc.) are hit as soon as the solver reaches them.

> **Requires a debug-built user library.** A `.pdb` file must sit next to your subroutine `.dll`
> (i.e. the DLL was built with debug info) — this is what triggers Adams' debug-launch path and lets
> breakpoints bind. By default the extension auto-detects a `.dll` with a matching `.pdb` next to the
> `.acf`; you can also set `msc-adams.solver.userLib` to point at a specific DLL.

> **Requires the C/C++ extension.** Solver subroutines are compiled native code, so debugging uses
> the `cppvsdbg` debugger provided by the
> [C/C++ extension (`ms-vscode.cpptools`)](https://marketplace.visualstudio.com/items?itemName=ms-vscode.cpptools).
> This extension is **not** bundled as a dependency (it is large and most users never debug
> subroutines), so the first time you use **Debug in Adams Solver** you will be prompted to install
> it if it is not already present.

#### Steps to debug a solver subroutine
1. Build your user subroutine into a **debug** `.dll` referenced by the model (e.g.
   `mdi.bat cr-u y sfosub.c -n mysub.dll` in an Adams terminal). Make sure the resulting `.pdb` is
   kept beside the `.dll`.
2. Open the subroutine source file in Visual Studio Code and set a breakpoint **on an executable
   line** (an assignment or a function call). Breakpoints placed on declarations, comments, or blank
   lines cannot bind — the debugger will report "No executable code is associated with this line".
3. Right-click the `.acf` file in the Explorer → **Debug in Adams Solver**.
   - If more than one debug-built `.dll` is found next to the `.acf`, you will be prompted to select
     one.
4. When the solver reaches your subroutine, execution breaks at the breakpoint and you can step
   through the code and inspect variables.

> **Tip:** If the solver fails to start, the otherwise-hidden Adams terminal is made visible so you
> can read the solver's error output.

## Snippets
Snippets for common Adams CMD and Python patterns.

![Adams CMD snippet expansion](https://github.com/bthornton191/adams_vscode/raw/HEAD/doc/int_for_loop_snippet.gif)

## CMD Linter
The extension includes a Language Server Protocol (LSP)-based linter for Adams View CMD files.
It flags unknown commands, invalid arguments, and other syntax errors as you type.

![CMD linter in action](https://github.com/bthornton191/adams_vscode/raw/HEAD/doc/linting.gif)

Diagnostic codes include:
| Code | Severity | Description |
|------|----------|-------------|
| E001 | Error | Unknown command |
| E002 | Error | Invalid macro parameter |
| E003 | Error | Invalid argument name |
| E004 | Error | Missing required argument |
| E005 | Error | Mutually exclusive arguments |
| E006 | Error | Duplicate argument |
| E105 | Error | Design function missing parentheses |
| W103 | Warning | Dangling continuation character |
| I202 | Info | Hardcoded Adams ID reference |

### Macro Scanning
Commands added by Adams products (Adams Car, Adams Machinery, Gear AT, Bearing AT, ...) are
built in: the linter recognises them like native Adams View commands without any setup.

Enable `msc-adams.linter.scanWorkspaceMacros` to let the linter discover your own macro files
(`.mac` by default) in the workspace. Once scanned, user-defined macros are recognised as valid
commands and their declared parameters are validated when the macro is called.

The linter also scans for User-Defined Element (UDE) definitions, recognising custom UDE commands
and their parameters.

![Linting and autocomplete working with custom macros](https://github.com/bthornton191/adams_vscode/raw/HEAD/doc/works_with_custom_macros.gif)

## Code Navigation

- **Go to Definition** — Ctrl+Click on any macro invocation, variable, part, marker, constraint, or UDE to jump to where it's defined.
- **Find All References** — Right-click → Find All References to see every usage across the workspace.
- **Macro Parameter Navigation** — Ctrl+Click on `$param_name` in a macro body to jump to its definition; Shift+F12 for all references.
- **Hover Documentation** — Hover over a macro invocation to see its help string (sourced from `!HELP_STRING` in the macro file header or the `help_string=` argument of an inline `macro create` statement). Hover over Adams commands to see argument details, types, and descriptions.

![Code navigation with Go to Definition and Find All References](https://github.com/bthornton191/adams_vscode/raw/HEAD/doc/cmd_linked_refs.gif)

# Extension Settings

This extension contributes the following settings:
  * `msc-adams.adamsLaunchCommand`: Path to the mdi.bat file in your Adams installation.
  * `msc-adams.aviewPortNumber`: Port number for connecting to Adams View (default: `5002`).
  * `msc-adams.aviewTimeoutSeconds`: Seconds to wait for Adams View to answer a query before giving up (default: `5`).
  * `msc-adams.aviewRunTimeoutSeconds`: Seconds Run Selection / Run File wait for Adams View to finish running a command or script before giving up (default: `0` = wait indefinitely). Adams View only answers after the script has finished, so any limit also caps how long a script may run.
  * `msc-adams.debugOptions`: Options passed to the Python debugger (e.g. `justMyCode`, `subProcess`).
  * `msc-adams.solver.userLib`: Path to the user subroutine DLL for "Debug in Adams Solver". Leave empty to auto-detect a debug-built DLL (`.dll` with a matching `.pdb`) next to the `.acf`.
  * `msc-adams.showDebuggerWarning`: Show a warning when attaching the debugger to Adams View 2023+.
  * `msc-adams.runInAdams.substituteSelf`: String to replace `$_self` with when running in Adams View.
  * `msc-adams.runInAdams.substituteParams`: Substitute macro parameters with their default values.
  * `msc-adams.runInAdams.autoLoadAdamspyStubs`: Automatically add adamspy stub files to the Python intellisense path.
  * `msc-adams.runInAdams.autoLoadAdamsSitePackages`: Automatically add Adams site-packages to the Python intellisense path.

<details>
<summary>CMD Linter Settings</summary>

## CMD Linter Settings

  * `msc-adams.linter.scanWorkspaceMacros`: When enabled, the CMD linter scans the workspace for
    macro files and uses them to suppress false "unknown command" errors for user-defined macros.
    Disabled by default.
  * `msc-adams.linter.macroPaths`: Glob patterns used to discover macro files when
    `scanWorkspaceMacros` is enabled. Defaults to `["**/*.mac"]`.
  * `msc-adams.linter.macroIgnorePaths`: Glob patterns for files or folders to exclude from macro
    scanning. Defaults to `[]`.
  * `msc-adams.linter.showMacroHint`: When a user-defined macro call triggers an E001 error, show
    a hint suggesting that `scanWorkspaceMacros` can be enabled. Defaults to `true`.
  * `msc-adams.linter.udePaths`: Glob patterns used to discover UDE definition files when
    `scanWorkspaceMacros` is enabled. Defaults to `["**/*.cmd"]`.
  * `msc-adams.linter.udeIgnorePaths`: Glob patterns for files or folders to exclude from UDE
    definition scanning. Defaults to `[]`.
  * `msc-adams.linter.enabled`: Enable or disable the CMD linter. Defaults to `true`.
  * `msc-adams.linter.pythonPath`: Path to the Python interpreter used to run the linter server. Leave empty to follow the Python extension: the server uses, in order, this setting, the environment selected in the Python extension (switching it restarts the server), `python.defaultInterpreterPath`, then `python` from `PATH`. The server needs **Python 3.11 or newer**; a selected environment older than 3.11 is skipped (the reason is logged to the *MSC Adams* output channel) and the next entry is used.
  * `msc-adams.linter.severity`: Minimum diagnostic severity to report (`"error"`, `"warning"`, or `"info"`). Defaults to `"info"`.

</details>

<details>
<summary>Customizing Syntax Colors</summary>

## Customizing Syntax Colors

You may override the extension's default syntax colors using the `editor.tokenColorCustomizations` setting. The extension uses the following scopes:
 * parameter.reference
 * variable
 * constant
 * arguments
 * parameter.definition
 * selfParameter
 * command.command
 * command.control
 * command.argument
 * command.argument.continued

The example below would change the color and font style of the `variable` scope

```json
"editor.tokenColorCustomizations": {     
  "textMateRules": [
    {
      "scope": "variable",
      "settings": {
          "foreground": "#02485e",
          "fontStyle": "bold"
      }
    }
  ]
}
```

</details>

<details>
<summary>Run In Adams: Substitute Params</summary>

## Run In Adams: Substitute Params
When enabled (default), the extension will substitute macro parameters (i.e. variables prefixed 
with `$`) in the macro/selection before running it in Adams View. This will only work if the 
parameter is defined in the macro with a default value 

For example, the following macro will run in Adams View with the parameter `$part` substituted with
 `PART_1` and `$mass` substituted with `1`.
```adams_cmd
!$part:t=part:d=PART_1
!$mass:t=real:d=1
part modify rigid_body mass_properties part=$part mass=$mass
```

However, the following macro ***will not run*** in Adams View because the parameter `$part` is not 
defined with a default value.
```adams_cmd
!$part:t=part
!$mass:t=real:d=1
part modify rigid_body mass_properties part=$part mass=$mass
```

</details>

<details>
<summary>Run In Adams: Substitute $_self</summary>

## Run In Adams: Substitute $_self
When running a macro or a selection of a macro, the extension will substitute `$_self` with the 
a user defined value. The default is `.mdi`. This is useful when the macro uses local variables.

> **Note:** It is common convention to clear out local variables at the end of a macro using 
> `var del var=$_self.*`. If using this convention, you should not use the default `.mdi`. Instead,
> it is recommended to create an empty library in adams view and set the value of 
> `msc-adams.runInAdams.substituteSelf` to the name of the library.

</details>

# Requirements

- [MSC Adams](https://www.cadence.com/en_US/home/tools/msc-software/adams.html)
- *(Optional, for "Debug in Adams Solver" only)* the [C/C++ extension (`ms-vscode.cpptools`)](https://marketplace.visualstudio.com/items?itemName=ms-vscode.cpptools). You will be prompted to install it on first use if it is missing.

**Open VSX (VSCodium, Cursor, etc.):** the build published to [Open VSX](https://open-vsx.org/extension/savvyanalyst/msc-adams) does not install Pylance, which is not hosted on Open VSX. Full Adams Python IntelliSense through the bundled stubs needs Pylance; in other editors you get whatever your Python language server provides.

# Known Issues

<details>
<summary>Show known issues</summary>

## Attaching the Debugger to Adams View does not work in version 2023
The debugger appears to attach but fails to stop at break points.

> **Tip:** A workaround is to simply import the threading module before attaching the debugger. The easiest 
> way to do this is to open the adams view command line, switch to python, and run 
> `import threading`. You can also automate this by adding 
> `var set var=.mdi.tmp_int int=(eval(run_python_code("import threading")))` to aviewAS.cmd.


## Attaching the Debugger to Adams View on Linux may need ptrace permission and gdb
*Debug Python Script in Adams* finds `aview.exe` on Linux, but debugpy attaches by PID using `gdb` and `ptrace`. The attach can fail if `gdb` is not installed or if `/proc/sys/kernel/yama/ptrace_scope` is `1` or higher (the default on Ubuntu and other distributions; RHEL 9 defaults to `0`).

> **Tip:** Install `gdb`. If `ptrace_scope` is not `0`, run `sudo sysctl -w kernel.yama.ptrace_scope=0` (resets on reboot) or grant the capability to the debugger. Attaching to a process owned by another user also needs root.


## Equal Sign In A String On A Continuation Line
An equal sign in a string on a continuation line (i.e. a line following `&`) breaks syntax 
highlighting for the rest of the file.

> A workaround is to add `!"` after the line with the equal sign. As shown below.

![Animation of issue when an equal sign is in a string on a continuation line](https://github.com/bthornton191/adams_vscode/raw/HEAD/doc/issue_equal_in_continuation_line.gif)

</details>

# Telemetry

The extension sends anonymous usage and error events to help prioritise work. No file paths, file
contents, command text, user names or machine names are sent. Reporting follows VS Code's
`telemetry.telemetryLevel` setting; set it to `off` to disable it. See
[docs/telemetry.md](https://github.com/bthornton191/adams_vscode/blob/HEAD/docs/telemetry.md) for
every event, what it contains and when it fires.

# Contributing

## Running the Adams suite

`npm run test:unit` needs no Adams install. `npm test` runs every suite in a real VS Code extension host and first launches Adams View in `test/working_directory` (set `ADAMS_TEST_LAUNCH_COMMAND` to an `mdi.bat`, or `ADAMS_LAUNCH_COMMAND`).

**Only one checkout can run the Adams suite at a time.** Adams View's command server listens on port 5002 (one suite also uses 5003), and only one Adams can own a port. If another checkout (or your own Adams View) already holds 5002, the run stops during setup, within seconds, with:

```
Port 5002 is held by an Adams View running in <other cwd>; stop it or wait for that run to finish, then re-run.
```

The fixture never kills an Adams View outside its own `test/working_directory`. Wait for the other run to finish or close that Adams View yourself, then re-run. The same error appears if, after launching, the server on the port turns out not to be the Adams that was just started.

If a run was interrupted while the `aviewPortNumber` suite was active, a stale `msc-adams.aviewPortNumber` may be left in `test/.vscode/settings.json` (gitignored). The next run removes it at setup and logs that it did.

# Support
Submit issues to https://github.com/bthornton191/adams_vscode/issues
