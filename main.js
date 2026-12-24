console.log(">>> MAIN.JS LOADED <<<");
const { app, BrowserWindow, ipcMain, dialog } = require("electron");
const { autoUpdater } = require("electron-updater");

const ModbusRTU = require("modbus-serial");
const { SerialPort } = require('serialport');
const path = require("path");
const iconPath = path.join(__dirname, 'src/assets/icon.ico');
const fs = require('fs');  // Changed from fs.promises to regular fs for sync operations
const fsPromises = require('fs').promises;  // Keep for async operations

// Define isDev IMMEDIATELY after all requires
const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged;
const MAIN_WINDOW_VITE_DEV_SERVER_URL = !app.isPackaged ? 'http://localhost:5173' : null;

let mainWindow;
let bypassClosePrompt = false;
let skipHomeOnClose = false;
// ============================
// AUTO-UPDATER CONFIGURATION
// ============================

// Configure auto-updater
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = true;


if (!isDev) {
  autoUpdater.on('checking-for-update', () => {
    console.log('Checking for updates...');
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-status', 'Checking for updates...');
    }
  });

  autoUpdater.on('update-available', (info) => {
    console.log('Update available:', info);
    if (mainWindow && !mainWindow.isDestroyed()) {
      // Send to UI component
      mainWindow.webContents.send('update-status', 'Update available');
      mainWindow.webContents.send('update-available', info);
    }
  });

  autoUpdater.on('update-not-available', () => {
    console.log('No updates available');
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-status', 'latest');
    }
  });

  autoUpdater.on('error', (err) => {
    console.error('Update error:', err);
    if (mainWindow && !mainWindow.isDestroyed()) {
      const errMsg = (err.message || err.toString() || '').toLowerCase();
      const isNotFoundError = errMsg.includes('404') ||
        errMsg.includes('not found') ||
        errMsg.includes('unable to find') ||
        errMsg.includes('cannot find') ||
        errMsg.includes('no published versions') ||
        errMsg.includes('err_updater_latest_version_not_found') ||
        errMsg.includes('err_updater_channel_file_not_found') ||
        errMsg.includes('err_updater_no_published_versions') ||
        errMsg.includes('latest.yml');

      if (isNotFoundError) {
        console.log('No updates found on server (treating as up-to-date).');
        mainWindow.webContents.send('update-status', 'latest');
      } else {
        mainWindow.webContents.send('update-status', `Error: ${err.message}`);
      }
    }
  });

  autoUpdater.on('download-progress', (progressObj) => {
    console.log(`Download progress: ${progressObj.percent}%`);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-progress', progressObj);
    }
  });

  autoUpdater.on('update-downloaded', (info) => {
    console.log('Update downloaded:', info);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-status', 'downloaded');
    }
  });
}

// ============================
// CSV LOGGING STATE
// ============================
let csvStream = null;
let csvFilePath = null;
let csvRows = [];
let csvRowIndexByKey = new Map();
let csvNeedsRewrite = false;
let csvOperationQueue = Promise.resolve();

function enqueueCsvOp(fn) {
  const result = csvOperationQueue.then(fn);
  csvOperationQueue = result.catch(() => {});
  return result;
}
// -------------------------
// Modbus / PLC settings - UPDATED BASED ON PYTHON CODE
// -------------------------
let PORT = null; // Auto-detected
const BAUDRATE = 9600;
const TIMEOUT = 0; // Using buffered read, timeout not as critical in this config

const COIL_POW = 1002
const COIL_EMER = 1003
const COIL_HOME = 2001;
const COIL_LLS = 1000;
const COIL_START = 2002;
const COIL_STOP = 2003;
const COIL_RESET = 2004;
const COIL_HEATING = 2012;
const COIL_HEATER = 2005;
const COIL_RETRACTION = 2006;
const COIL_MANUAL = 2070;
const COIL_INSERTION = 2008;
const COIL_RET = 2009;
const COIL_CLAMP = 2007;

const REG_DISTANCE = 6116; // D116 — 2 registers (32-bit float)
const REG_FORCE = 54;  // 2 registers (32-bit float)
const REG_TEMP = 503; // 1 register (16-bit integer)
const REG_MANUAL_DISTANCE = 6550; // D550 — 2 registers (32-bit float)

// Load Cell Calibration Coils & Registers
const COIL_CALIB_NORMAL = 2400;    // M400 Normal
const COIL_CALIB_TARE = 2401;      // M401 Tare / Tear
const COIL_CALIB_CALIBRATE = 2402; // M402 Calibrate
const COIL_MANUAL_TARE = 2403;     // M403 Manual Tare

const REG_PLC_REALTIME = 0;        // R0 PLC Real-time value
const REG_RAW_FORCE = 1;           // R1 Raw Force value
const REG_WEIGHT_RANGE = 2;        // R2 Weight range parameter sent to PLC from UI

// Global State
let isConnected = false;
let isConnecting = false;
const client = new ModbusRTU();

// Register error listener on Modbus client to prevent uncaught exceptions on serial aborts
client.on('error', (err) => {
  console.warn("⚠️ Modbus client background warning:", err?.message || err);
});

async function safeCloseClient() {
  if (client && client.isOpen) {
    try {
      await client.close();
    } catch (e) {
      // Ignore close errors
    }
  }
}

// PLC Cache & Command Queue
let plcState = {
  distance: 0,
  force_mN: 0,
  temperature: 0,
  manualDistance: 0,
  coilLLS: false,
  clamp: false,
  heater: false,
  insertion: false,
  retraction: false,
  rawForce: 0,           // R1
  realtimePlcValue: 0,   // R0
  weightRange: 0,        // R2
  calibrationMode: 'normal', // 'normal' | 'tare' | 'calibrate'
  lastUpdated: 0
};

// Queue items: { id, type: 'write', task: async () => {}, resolve, reject }
const commandQueue = [];
let isLoopRunning = false;

// ============================
// CONFIGURATION FILE SETTINGS
// ============================
const CONFIG_FILE_PATH = path.join(app.getPath('documents'), 'CTTM.json');


// -------------------------
// Connect & Verify Modbus Port
// -------------------------
async function testAndConnectPort(targetPort) {
  try {
    console.log("🔌 Attempting to connect to Modbus on", targetPort);

    // Safely close existing connection if any
    await safeCloseClient();
    await new Promise(resolve => setTimeout(resolve, 100));

    await client.connectRTUBuffered(targetPort, {
      baudRate: BAUDRATE,
      dataBits: 8,
      stopBits: 1,
      parity: 'Even'
    });

    client.setID(1);
    client.setTimeout(300); // 300ms verification timeout

    // CRITICAL: Verify with a read BEFORE setting isConnected = true
    await client.readCoils(COIL_LLS, 1);

    // Verification succeeded
    PORT = targetPort;
    isConnected = true;
    console.log("✅ Verified Modbus device on", PORT);

    // Update UI to show connection status
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('modbus-status', 'connected');
    }

    return true;
  } catch (err) {
    console.warn(`⚠️ Failed to verify Modbus on ${targetPort}:`, err.message);
    isConnected = false;
    await safeCloseClient();
    return false;
  }
}

async function connectModbus(targetPort) {
  return await testAndConnectPort(targetPort);
}

// -------------------------
// Helper: Find and Connect to Port logic
// -------------------------
async function findAndConnectPort() {
  try {
    console.log("🔍 Scanning for available COM ports...");
    const allPorts = await SerialPort.list();
    console.log("Found ports:", allPorts.map(p => `${p.path} (${p.friendlyName || p.pnpId || 'Unknown'})`).join(', '));

    // Filter out Bluetooth virtual COM ports (BTHENUM) which cause hang and abort errors
    const validPorts = allPorts.filter(p => {
      const pnp = (p.pnpId || '').toUpperCase();
      const friendly = (p.friendlyName || '').toLowerCase();
      const manufacturer = (p.manufacturer || '').toLowerCase();

      const isBluetooth = pnp.includes('BTHENUM') ||
        friendly.includes('bluetooth') ||
        manufacturer.includes('bluetooth');
      return !isBluetooth;
    });

    if (validPorts.length === 0) {
      console.log("⚠️ No physical USB COM ports found (Bluetooth ports ignored).");
      return false;
    }

    console.log("Physical ports to test:", validPorts.map(p => p.path).join(', '));

    for (const portInfo of validPorts) {
      const portPath = portInfo.path;
      console.log(`👉 Trying port: ${portPath}`);

      const success = await testAndConnectPort(portPath);
      if (success) {
        return true;
      }
    }

    console.log("❌ Could not find a valid Modbus device on any physical port.");
    return false;

  } catch (err) {
    console.error("Error scanning ports:", err);
    return false;
  }
}

// -------------------------
// Auto connect to port - UPDATED
// -------------------------
async function autoConnectPort() {
  if (isConnecting) {
    console.log("⏳ Connection scan already in progress. Skipping duplicate request.");
    return false;
  }

  isConnecting = true;
  try {
    console.log("🔄 Attempting auto-connect...");

    // 1. Try last known PORT first if exists
    if (PORT && await testAndConnectPort(PORT)) {
      console.log(`✅ Quick re-connect successful on ${PORT}`);
      return true;
    }

    // 2. Scan all valid physical ports
    const connected = await findAndConnectPort();

    if (!connected) {
      isConnected = false;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('modbus-status', 'disconnected');
      }
    }
    return connected;
  } catch (error) {
    console.log("⚠️ Auto-connect error:", error.message);
    isConnected = false;
    return false;
  } finally {
    isConnecting = false;
  }
}

// -------------------------
// Manual connect (with error dialog) - NEW FUNCTION
// -------------------------
async function manualConnectModbus() {
  try {
    console.log("🔌 Manual connection scan...");
    const connected = await autoConnectPort();

    if (!connected && mainWindow && !mainWindow.isDestroyed()) {
      dialog.showErrorBox(
        'Modbus Connection Error',
        `No Modbus machine detected.\n\nPlease check:\n1. Machine power is turned ON\n2. USB cable is securely connected to the computer\n3. USB serial driver (CH340 / CP210x / FTDI) is recognized in Device Manager`
      );
    }

    return connected;
  } catch (error) {
    console.error("Manual connect error:", error.message);
    return false;
  }
}

// Monitoring states
let lastLLSState = false;
let lastEmerState = false;
let lastPowState = false;
let isHardwareStopActive = false;

// -------------------------
// Helper: Perform Safety Stop
// -------------------------
async function performSafetyStop(reason) {
  console.log(`⚠️ SAFETY STOP TRIGGERED: ${reason}`);

  // 1. Update internal states to STOP all movements/heaters
  coilState.retraction = false;
  coilState.heater = false;
  coilState.manualRet = false;
  coilState.heating = false;
  insertionState = false;
  retState = false;

  // 2. Clear command queue to prevent pending actions
  commandQueue.length = 0;

  // 3. Directly write STOP coil to PLC (bypassing queue for safety)
  if (!isHardwareStopActive) {
    isHardwareStopActive = true;
    try {
      if (isConnected && client.isOpen) {
        await client.writeCoil(COIL_STOP, true);
        await client.writeCoil(COIL_START, false);
        await client.writeCoil(COIL_HEATER, false);
        await client.writeCoil(COIL_HEATING, false);
        await client.writeCoil(COIL_INSERTION, false);
        await client.writeCoil(COIL_RET, false);
        console.log("🛑 Global Stop coils written to PLC (Hardware Stop Active)");
      }
    } catch (err) {
      console.error("❌ Failed to write safety stop coils:", err.message);
      isHardwareStopActive = false; // Allow retry on next loop
    }
  }
}



// ============================
// CSV LOGGING FUNCTIONS
// ============================
const RAW_CSV_HEADER =
  "Timestamp,Distance(mm),Force(mN),Temperature,ConfigName,PathLength,ThresholdForce,InsertionStrokeLength,RetractionStrokelength,NumberOfCurves,CurveDistances,Direction";

function escapeRawCsvField(val) {
  if (val === null || val === undefined) return "";
  const str = String(val);
  if (str.includes(",") || str.includes('"') || str.includes("\n") || str.includes("\r")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function parseCsvLine(line) {
  const fields = [];
  let i = 0;

  while (i <= line.length) {
    if (i === line.length) {
      if (line.endsWith(",")) fields.push("");
      break;
    }

    if (line[i] === '"') {
      let j = i + 1;
      let parsed = "";
      let validQuoted = false;

      while (j < line.length) {
        if (line[j] === '"') {
          if (j + 1 < line.length && line[j + 1] === '"') {
            parsed += '"';
            j += 2;
          } else if (j + 1 === line.length || line[j + 1] === ",") {
            validQuoted = true;
            break;
          } else {
            break;
          }
        } else {
          parsed += line[j];
          j++;
        }
      }

      if (validQuoted) {
        fields.push(parsed);
        i = j + 2; // skip closing quote and comma (if any)
        if (j + 1 === line.length) break;
        continue;
      }
    }

    const nextComma = line.indexOf(",", i);
    if (nextComma === -1) {
      fields.push(line.slice(i));
      break;
    }
    fields.push(line.slice(i, nextComma));
    i = nextComma + 1;
  }

  return fields;
}

function normalizeCsvDirection(direction) {
  if (typeof direction !== "string") return null;
  const trimmed = direction.trim().toLowerCase();
  if (trimmed === "retraction") return "Retraction";
  if (trimmed === "insertion") return "Insertion";
  return null;
}

async function finalizeActiveCsvStream() {
  if (csvStream) {
    const streamToClose = csvStream;
    csvStream = null;
    await new Promise((resolve) => streamToClose.end(resolve));
  }

  if (csvNeedsRewrite && csvFilePath) {
    const fullContent = RAW_CSV_HEADER + "\n" + csvRows.map((r) => r.line).join("");
    await fsPromises.writeFile(csvFilePath, fullContent, "utf8");
  }

  csvRows = [];
  csvRowIndexByKey = new Map();
  csvNeedsRewrite = false;
  csvFilePath = null;
}

async function startCSVLogging(config) {
  return enqueueCsvOp(async () => {
    try {
      await finalizeActiveCsvStream();

      const logsDir = path.join(app.getPath("documents"), "CTTM_Logs");

      if (!fs.existsSync(logsDir)) {
        fs.mkdirSync(logsDir, { recursive: true });
      }

      const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
      csvFilePath = path.join(
        logsDir,
        `${config?.configName || "Process"}_${timestamp}.csv`
      );

      csvRows = [];
      csvRowIndexByKey = new Map();
      csvNeedsRewrite = false;

      csvStream = fs.createWriteStream(csvFilePath, { flags: "a" });

      // CSV HEADER
      csvStream.write(RAW_CSV_HEADER + "\n");

      return { success: true, filePath: csvFilePath };
    } catch (error) {
      console.error("CSV start error:", error);
      return { success: false, error: error.message };
    }
  });
}

async function appendCSVData(data, config) {
  return enqueueCsvOp(async () => {
    try {
      if (!csvStream) {
        throw new Error("CSV stream not initialized");
      }

      const distNum = Number(data?.distance);
      const forceNum = Number(data?.force_mN);
      if (!Number.isFinite(distNum) || !Number.isFinite(forceNum)) {
        return { success: true, skipped: true };
      }

      const formattedDistance = distNum.toFixed(2);
      const formattedForce = forceNum.toFixed(2);
      const normalizedDist = Number(formattedDistance);
      const normalizedForce = Number(formattedForce);
      const direction = normalizeCsvDirection(data?.direction) || "Insertion";
      const key = `${direction}:${formattedDistance}`;

      const buildRowLine = (forceStr) =>
        [
          new Date().toISOString(),
          formattedDistance,
          forceStr,
          data?.temperature ?? 0,
          config?.configName ?? "",
          config?.pathlength ?? "",
          config?.thresholdForce ?? "",
          config?.insertionLength ?? "",
          config?.retractionLength ?? "",
          config?.numberOfCurves ?? "",
          JSON.stringify(config?.curveDistances || {}),
          direction,
        ]
          .map(escapeRawCsvField)
          .join(",") + "\n";

      const existingIdx = csvRowIndexByKey.get(key);
      if (existingIdx === undefined) {
        const rowLine = buildRowLine(formattedForce);
        csvRowIndexByKey.set(key, csvRows.length);
        csvRows.push({
          key,
          direction,
          distance: normalizedDist,
          force: normalizedForce,
          formattedForce,
          line: rowLine,
        });
        csvStream.write(rowLine);
      } else {
        const existing = csvRows[existingIdx];
        if (
          formattedForce !== existing.formattedForce &&
          Math.abs(normalizedForce) >= Math.abs(existing.force)
        ) {
          existing.force = normalizedForce;
          existing.formattedForce = formattedForce;
          existing.line = buildRowLine(formattedForce);
          csvNeedsRewrite = true;
        }
      }

      return { success: true };
    } catch (error) {
      console.error("CSV append error:", error);
      return { success: false, error: error.message };
    }
  });
}

async function stopCSVLogging() {
  return enqueueCsvOp(async () => {
    try {
      await finalizeActiveCsvStream();
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });
}

async function getLogFiles() {
  try {
    const logsDir = path.join(app.getPath("documents"), "CTTM_Logs");

    if (!fs.existsSync(logsDir)) {
      return [];
    }

    const files = await fsPromises.readdir(logsDir);
    const csvFiles = files.filter(file => file.endsWith('.csv'));

    const logFiles = [];

    for (const file of csvFiles) {
      const filePath = path.join(logsDir, file);
      const stats = await fsPromises.stat(filePath);

      // Extract configuration name and timestamp from filename
      const fileNameWithoutExt = file.replace('.csv', '');
      const parts = fileNameWithoutExt.split('_');
      const configName = parts.slice(0, -1).join('_');
      const timestamp = parts[parts.length - 1];

      // Parse the date properly
      let formattedDate = 'Invalid Date';
      try {
        // The timestamp is in format: 2026-01-02T10-01-00-000Z
        // Extract date parts
        const match = timestamp.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/);
        if (match) {
          const [_, year, month, day, hour, minute, second] = match;
          const date = new Date(year, month - 1, day, hour, minute, second);
          formattedDate = date.toLocaleString();
          console.error("Date Formatted: ", formattedDate);

        }
      } catch (e) {
        console.log('Date parsing error:', e.message);
      }

      logFiles.push({
        filename: file,
        displayName: `${configName}`,
        filePath: filePath,
        date: stats.mtime.toISOString().split('T')[0],
        time: timestamp,
        configName: configName,
        mtime: stats.mtime
      });
    }

    // Sort by modification time (newest first)
    return logFiles.sort((a, b) => b.mtime - a.mtime);


  } catch (error) {
    console.error('Error getting log files:', error);
    return [];
  }
}

async function readLogFile(filePath) {
  try {
    const rawContent = await fsPromises.readFile(filePath, 'utf8');
    const data = rawContent.replace(/^\uFEFF/, '');
    const lines = data.split(/\r?\n/).filter((line) => line.trim() !== '');

    if (lines.length <= 1) {
      return { success: false, error: 'Empty or invalid CSV file' };
    }

    const headers = parseCsvLine(lines[0]).map((h) => h.trim());
    const findHeaderIdx = (name, fallback) => {
      const idx = headers.findIndex((h) => h.toLowerCase() === name.toLowerCase());
      return idx !== -1 ? idx : fallback;
    };

    const distIdx = findHeaderIdx('Distance(mm)', 1);
    const forceIdx = findHeaderIdx('Force(mN)', 2);
    const tempIdx = findHeaderIdx('Temperature', 3);
    const dirIdx = findHeaderIdx('Direction', -1);

    const configData = extractConfigFromCsv(data);
    const processData = [];

    // Skip header line
    for (let i = 1; i < lines.length; i++) {
      const values = parseCsvLine(lines[i]);
      if (values.length <= Math.max(distIdx, forceIdx)) continue;

      const force = parseFloat(values[forceIdx]);
      const distance = parseFloat(values[distIdx]);
      if (!Number.isFinite(distance) || !Number.isFinite(force)) continue;

      const tempVal = parseFloat(values[tempIdx]);
      let direction = null;
      if (dirIdx !== -1) {
        const candidateDir =
          values.length > headers.length
            ? values[values.length - 1]
            : values[dirIdx];
        direction = normalizeCsvDirection(candidateDir);
      }

      processData.push({
        time: i - 1,
        distance: Number(distance.toFixed(2)),
        force: Number(force.toFixed(2)), // Keep in mN for consistency with real-time graph
        temperature: Number.isFinite(tempVal) ? tempVal : 0,
        ...(direction ? { direction } : {}),
      });
    }

    return {
      success: true,
      data: processData,
      configData: configData,
      rawData: data
    };

  } catch (error) {
    console.error('Error reading log file:', error);
    return { success: false, error: error.message };
  }
}

function extractConfigFromCsv(csvData) {
  const lines = csvData
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '');

  const config = {
    configName: 'Unknown',
    pathlength: '--',
    thresholdForce: '--',
    insertionLength: '--',        // Insertion stroke length
    retractionLength: '--',   // RetractionStrokelength
    numberOfCurves: '--',
    curveDistances: {}
  };

  // Read configuration from first data row
  if (lines.length > 1) {
    const headers = parseCsvLine(lines[0]).map((h) => h.trim());
    const firstDataRow = parseCsvLine(lines[1]);

    const findCol = (name, fallback) => {
      const idx = headers.findIndex((h) => h.toLowerCase() === name.toLowerCase());
      return idx !== -1 ? idx : fallback;
    };

    const nameIdx = findCol('ConfigName', 4);
    const pathIdx = findCol('PathLength', 5);
    const forceIdx = findCol('ThresholdForce', 6);
    const insIdx = findCol('InsertionStrokeLength', 7);
    const retIdx = findCol('RetractionStrokelength', 8);
    const curvesCountIdx = findCol('NumberOfCurves', 9);
    const curveDistancesIdx = findCol('CurveDistances', 10);
    const dirIdx = findCol('Direction', -1);

    // Ensure row has enough columns
    if (firstDataRow.length >= 10) {
      config.configName = firstDataRow[nameIdx] || 'Unknown';
      config.pathlength = firstDataRow[pathIdx] || '--';
      config.thresholdForce = firstDataRow[forceIdx] || '--';
      config.insertionLength = firstDataRow[insIdx] || '--';
      config.retractionLength = firstDataRow[retIdx] || '--';
      config.numberOfCurves = firstDataRow[curvesCountIdx] || '--';

      // Parse curve distances
      try {
        if (firstDataRow.length > curveDistancesIdx) {
          let curveDistancesStr;
          if (firstDataRow.length <= headers.length) {
            curveDistancesStr = (firstDataRow[curveDistancesIdx] || '').trim();
          } else {
            // Fallback for legacy rows with unquoted commas inside CurveDistances JSON
            const endSlice =
              dirIdx !== -1 && normalizeCsvDirection(firstDataRow[firstDataRow.length - 1])
                ? firstDataRow.length - 1
                : firstDataRow.length;
            curveDistancesStr = firstDataRow.slice(curveDistancesIdx, endSlice).join(',').trim();
          }

          // Handle potential issues with surrounding quotes or escapes
          if (curveDistancesStr.startsWith('"') && curveDistancesStr.endsWith('"')) {
            curveDistancesStr = curveDistancesStr.slice(1, -1);
          }

          curveDistancesStr = curveDistancesStr.replace(/""/g, '"').replace(/\\"/g, '"');

          if (curveDistancesStr) {
            config.curveDistances = JSON.parse(curveDistancesStr);
          }
        }
      } catch (e) {
        console.log('Could not parse curve distances:', e.message);
      }
    }
  }

  return config;
}


async function deleteLogFile(filePath) {
  try {
    await fsPromises.unlink(filePath);
    return { success: true };
  } catch (error) {
    console.error('Error deleting log file:', error);
    return { success: false, error: error.message };
  }
}

// ============================
// Create Window - Updated for electron-builder
// ============================
function createWindow() {
  const preloadPath = isDev
    ? path.join(__dirname, 'src/preload.js')
    : path.join(__dirname, '.vite/build/preload/preload.js');

  console.log('Preload path:', preloadPath);
  console.log('Preload file exists:', fs.existsSync(preloadPath));

  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 1100,
    minHeight: 650,
    icon: iconPath,
    webPreferences: {
      preload: preloadPath,
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  mainWindow.setMenu(null);

  // Load the renderer
  if (isDev) {
    mainWindow.loadURL('http://localhost:5173');
    mainWindow.webContents.openDevTools();
  } else {
    // Correctly points to the production build output
    mainWindow.loadFile(path.join(__dirname, '.vite/build/renderer/main_window/index.html'));
  }

  // Auto-connect after window is ready
  mainWindow.on('ready-to-show', () => {
    console.log('🪟 Window is ready');
    // Delay auto-connect to ensure UI is loaded
    setTimeout(() => {
      autoConnectPort();
    }, 2000);
  });

  let isQuittingGracefully = false;

  // Handle window close - ensure machine is homed before app exits
  mainWindow.on('close', async (event) => {
    if (isQuittingGracefully) {
      return; // Allow close if already completed homing
    }

    if (!bypassClosePrompt && mainWindow && !mainWindow.isDestroyed()) {
      const currentUrl = mainWindow.webContents.getURL();
      const isProtectedMode =
        currentUrl.includes('#/process-mode') || currentUrl.includes('#/manual-mode');

      if (isProtectedMode) {
        event.preventDefault();
        mainWindow.webContents.send('app-close-requested');
        return;
      }
    }

    const shouldSkipHomeCoil = skipHomeOnClose;
    bypassClosePrompt = false;
    skipHomeOnClose = false;

    // Check if machine is away from home (COIL_LLS / X1 is false) and connected
    if (isConnected && !plcState.coilLLS) {
      event.preventDefault();
      isQuittingGracefully = true;

      // Hide window so UI closes immediately for the user
      try {
        mainWindow.hide();
      } catch (e) {}

      if (!shouldSkipHomeCoil) {
        console.log("⏳ Application closing: Machine is not at home position (X1 bit is OFF). Triggering homing before exit...");

        try {
          await client.writeCoil(COIL_HOME, true);
          console.log("✅ Homing coil (COIL_HOME) turned ON for exit shutdown");
        } catch (err) {
          console.error("Failed to turn on homing coil during close:", err.message);
        }
      } else {
        console.log("⏳ Application closing: Process reset triggered. Waiting for machine to reach home position (X1 bit)...");
      }

      // Keep polling until machine reaches home position (COIL_LLS is true) or timeout
      const startTime = Date.now();
      const maxWaitTime = 40000; // 40s max safety timeout

      const homingCheckInterval = setInterval(async () => {
        const timedOut = Date.now() - startTime > maxWaitTime;
        if (plcState.coilLLS || timedOut) {
          clearInterval(homingCheckInterval);
          console.log(
            plcState.coilLLS
              ? "✅ Homing completed successfully before shutdown! (X1 active)"
              : "⚠️ Homing wait timed out before shutdown."
          );

          try {
            if (client.isOpen) {
              await client.close();
            }
          } catch (e) {}

          app.exit(0);
        }
      }, 200);
    }
  });

  // Handle window closed
  mainWindow.on('closed', () => {
    // Cleanup logic handled by window-all-closed or app quit
    mainWindow = null;
  });
};

// -------------------------
// Data conversion helpers - UPDATED BASED ON PYTHON LOGIC
// -------------------------
function registersToFloat32LE(register1, register2) {
  const buffer = new ArrayBuffer(4);
  const view = new DataView(buffer);

  view.setUint16(0, register1, true);
  view.setUint16(2, register2, true);

  return view.getFloat32(0, true);
}


// -------------------------
// Safe register reading
// -------------------------
async function safeReadRegisters(address, count) {
  try {
    if (!client.isOpen) {
      throw new Error('Modbus connection is not open');
    }
    return await client.readHoldingRegisters(address, count);
  } catch (err) {
    console.error(`Error reading register ${address}:`, err.message);
    throw err;
  }
}

// -------------------------
// Background Modbus Processing Loop
// -------------------------
let consecutiveErrors = 0;

async function processModbusLoop() {
  if (isLoopRunning) return;
  isLoopRunning = true;
  console.log("🔄 Background Modbus Loop Started");

  while (true) {
    // 0. Critical Check: Unexpected Port Closure
    if (isConnected && !client.isOpen) {
      console.error("❌ Port closed unexpectedly (client.isOpen is false). Triggering disconnect.");
      isConnected = false;
      consecutiveErrors = 0;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('modbus-status', 'disconnected');
      }
    }

    // 1. Check Connection
    if (!isConnected || !client.isOpen || isConnecting) {
      // Wait before checking again
      await new Promise(resolve => setTimeout(resolve, 500));
      continue;
    }

    try {
      // 2. Process High Priority Commands FIRST
      if (commandQueue.length > 0) {
        const cmd = commandQueue.shift();
        try {
          const result = await cmd.task();
          cmd.resolve(result);
        } catch (e) {
          console.error(`❌ Command ${cmd.commandName} failed:`, e.message);
          cmd.reject(e);
        }
        continue;
      }

      // 3. Read Data Cycle
      let cycleSuccess = false;
      let currentEmerState = lastEmerState;
      let currentPowState = lastPowState;

      // Read COIL_LLS
      try {
        const llsResult = await client.readCoils(COIL_LLS, 1);
        const currentLLSState = Boolean(llsResult.data[0]);
        plcState.coilLLS = currentLLSState;
        cycleSuccess = true;
        if (currentLLSState !== lastLLSState) {
          if (currentLLSState) retState = false;
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('lls-status', currentLLSState.toString());
          }
          lastLLSState = currentLLSState;
        }
      } catch (e) { }

      // Read Control Coils (Feedback Loop)
      try {
        const ctrlRes = await client.readCoils(COIL_CLAMP, 3);
        plcState.clamp = Boolean(ctrlRes.data[0]);     // 2007
        plcState.insertion = Boolean(ctrlRes.data[1]); // 2008
        plcState.retraction = Boolean(ctrlRes.data[2]);// 2009
      } catch (e) { }

      // Read Safety Coils
      let emerSuccess = false;
      let powSuccess = false;

      try {
        const emerResult = await client.readCoils(COIL_EMER, 1);
        currentEmerState = Boolean(emerResult.data[0]);
        emerSuccess = true;
        cycleSuccess = true;
      } catch (e) { }

      try {
        const powResult = await client.readCoils(COIL_POW, 1);
        currentPowState = !Boolean(powResult.data[0]);
        powSuccess = true;
        cycleSuccess = true;
      } catch (e) { }

      // Global Safety Check - only check if coil read succeeded
      if (emerSuccess && currentEmerState) {
        await performSafetyStop("Emergency Pressed");
      } else if (powSuccess && !currentPowState) {
        await performSafetyStop("Power OFF");
      } else {
        isHardwareStopActive = false;
      }

      // Emit Safety Updates
      if (emerSuccess && currentEmerState !== lastEmerState) {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('emergency-status', currentEmerState);
        }
        lastEmerState = currentEmerState;
      }
      if (powSuccess && currentPowState !== lastPowState) {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('power-status', currentPowState);
        }
        lastPowState = currentPowState;
      }

      // Read Registers
      try {
        const dRes = await client.readHoldingRegisters(REG_DISTANCE, 2);
        const rawDist = registersToFloat32LE(dRes.data[0], dRes.data[1]);
        plcState.distance = Number.isFinite(rawDist) ? Number(rawDist.toFixed(2)) : 0;
        cycleSuccess = true;
      } catch (e) { }

      try {
        const fRes = await client.readHoldingRegisters(REG_FORCE, 2);
        plcState.force_mN = registersToFloat32LE(fRes.data[0], fRes.data[1]);
        cycleSuccess = true;
      } catch (e) { }

      try {
        const mdRes = await client.readHoldingRegisters(REG_MANUAL_DISTANCE, 2);
        const rawManualDist = registersToFloat32LE(mdRes.data[0], mdRes.data[1]);
        plcState.manualDistance = Number.isFinite(rawManualDist) ? Number(rawManualDist.toFixed(2)) : 0;
        cycleSuccess = true;
      } catch (e) { }

      // Read Calibration Registers (R0, R1, R2)
      try {
        const calibRegs = await client.readHoldingRegisters(REG_PLC_REALTIME, 3);
        const toSignedInt16 = (val) => (val > 32767 ? val - 65536 : val);
        plcState.realtimePlcValue = toSignedInt16(calibRegs.data[0]); // R0: Signed 16-bit integer
        plcState.rawForce = toSignedInt16(calibRegs.data[1]);         // R1: Signed 16-bit integer
        plcState.weightRange = calibRegs.data[2];                    // R2: Weight range parameter (0-1000)
        cycleSuccess = true;
      } catch (e) { }

      // Read Calibration Coils (M10, M11, M12)
      try {
        const calibCoils = await client.readCoils(COIL_CALIB_NORMAL, 3);
        const m10 = Boolean(calibCoils.data[0]);
        const m11 = Boolean(calibCoils.data[1]);
        const m12 = Boolean(calibCoils.data[2]);
        if (m10) plcState.calibrationMode = 'normal';
        else if (m11) plcState.calibrationMode = 'tare';
        else if (m12) plcState.calibrationMode = 'calibrate';
      } catch (e) { }

      // 4. Connection Success/Failure Tracking
      if (cycleSuccess) {
        consecutiveErrors = 0;
      } else {
        consecutiveErrors++;
        if (consecutiveErrors >= 5) {
          console.warn("⚠️ 5 consecutive Modbus read errors. Disconnecting...");
          isConnected = false;
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('modbus-status', 'disconnected');
          }
          await safeCloseClient();
          consecutiveErrors = 0;
        }
      }

      plcState.lastUpdated = Date.now();

    } catch (loopError) {
      console.error("⚠️ Modbus loop error:", loopError.message);
      // Wait a bit longer on error
      await new Promise(resolve => setTimeout(resolve, 500));
      continue;
    }

    // 5. Yield / Wait
    // Short wait to prevent blocking event loop, but keep high poll rate
    // 20ms = ~50 polls/sec theoretical max (in practice less due to serial latency)
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

// Start the loop
processModbusLoop();


// -------------------------
// Read PLC Data Function - SERVES CACHE
// -------------------------
async function readPLCData() {
  if (!isConnected) {
    return {
      success: false,
      message: 'Not connected to PLC'
    };
  }

  // Return cached state immediately
  return {
    success: true,
    distance: plcState.distance,
    distanceDisplay: `${Number.isFinite(plcState.distance) ? plcState.distance.toFixed(2) : '--'} mm`,

    force_mN: plcState.force_mN,
    forceDisplay: `${plcState.force_mN} mN`,

    temperature: plcState.temperature,
    temperatureDisplay: `${plcState.temperature.toFixed(1)} °C`,

    manualDistance: plcState.manualDistance,
    manualDistanceDisplay: `${Number.isFinite(plcState.manualDistance) ? plcState.manualDistance.toFixed(2) : '--'} mm`,

    coilLLS: plcState.coilLLS,
    clamp: plcState.clamp,
    heater: plcState.heater,
    insertion: plcState.insertion,
    retraction: plcState.retraction,

    // Calibration data
    rawForce: plcState.rawForce,
    realtimePlcValue: plcState.realtimePlcValue,
    weightRange: plcState.weightRange,
    calibrationMode: plcState.calibrationMode,

    // Raw data stub for compatibility if needed
    rawRegisters: {}
  };
}

// ============================
// CONFIGURATION FILE SETTINGS
// ===========================

// Helper function to ensure config file exists
async function ensureConfigFile() {
  try {
    await fsPromises.access(CONFIG_FILE_PATH);
  } catch (error) {
    // Create empty JSON array for configurations
    const emptyConfigs = [];
    await fsPromises.writeFile(CONFIG_FILE_PATH, JSON.stringify(emptyConfigs, null, 2), 'utf8');
    console.log('Created new JSON config file:', CONFIG_FILE_PATH);
  }
}

// Read configuration file (JSON format)
async function readConfigurations() {
  try {
    await ensureConfigFile();

    const data = await fsPromises.readFile(CONFIG_FILE_PATH, 'utf8');

    try {
      const configs = JSON.parse(data);
      // Ensure curveDistances exists for each config
      return configs.map(config => ({
        ...config,
        curveDistances: config.curveDistances || {}
      }));
    } catch (parseError) {
      console.error('Error parsing JSON config file:', parseError);
      // If JSON is invalid, return empty array
      return [];
    }
  } catch (error) {
    console.error('Error reading config file:', error);
    return [];
  }
}

// Write configuration file (JSON format)
async function writeConfigurations(configs) {
  try {
    // Ensure curveDistances is properly formatted
    const formattedConfigs = configs.map(config => ({
      configName: config.configName || '',
      pathlength: config.pathlength || '',
      thresholdForce: config.thresholdForce || '',
      insertionLength: config.insertionLength || '',
      retractionLength: config.retractionLength || '',
      numberOfCurves: config.numberOfCurves || '',
      curveDistances: config.curveDistances || {}
    }));

    await fsPromises.writeFile(
      CONFIG_FILE_PATH,
      JSON.stringify(formattedConfigs, null, 2),
      'utf8'
    );
    return true;
  } catch (error) {
    console.error('Error writing JSON config file:', error);
    return false;
  }
}

// -------------------------
// Pulse coil helper
// -------------------------
async function pulseCoil(coil) {
  if (!isConnected) {
    throw new Error('Modbus not connected');
  }

  try {
    await client.writeCoil(coil, true);
    console.log(`Coil ${coil} turned ON`);

    setTimeout(async () => {
      try {
        await client.writeCoil(coil, false);
        console.log(`Coil ${coil} turned OFF`);
      } catch (e) {
        console.error(`Error turning off coil ${coil}:`, e.message);
      }
    }, 2000);

  } catch (err) {
    console.error(`Error pulsing coil ${coil}:`, err.message);
    throw err;
  }
}

// -------------------------
// Safe command execution - QUEUED VERSION
// -------------------------
function safeExecute(commandName, action) {
  return new Promise((resolve, reject) => {
    // 1. Validate connection first (fail fast)
    // Note: client.isOpen checks properly, isConnected is our own flag
    // We check isConnected to keep consistent with existing logic
    if (!isConnected) {
      console.log(`❌ ${commandName}: Modbus not connected (Rejected immediately)`);
      return resolve({
        success: false,
        message: 'Modbus not connected.',
        error: 'NOT_CONNECTED'
      });
    }

    // 2. Push to queue
    commandQueue.push({
      commandName,
      task: async () => {
        try {
          // Wrap the action to ensure it returns standard format or throws
          const result = await action();
          // Automatically inject success: true so frontend is happy
          return { success: true, ...result };
        } catch (e) {
          throw e;
        }
      },
      resolve,
      reject
    });
  });
}

const coilState = {
  heating: false,
  heater: false,
  retraction: false,
  manualRet: false
};
// -------------------------
// IPC handlers - ADD MANUAL CONNECT HANDLER
// -------------------------

// NEW: Manual connect handler
ipcMain.handle("connect-modbus", async () => {
  return await manualConnectModbus();
});

ipcMain.handle("check-emergency-status", async () => {
  return { active: lastEmerState };
});

ipcMain.handle("check-power-status", async () => {
  return { active: lastPowState };
});

ipcMain.handle("close-app", async (event, options = {}) => {
  bypassClosePrompt = true;
  skipHomeOnClose = Boolean(options?.skipHomeCoil);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.close();
  }
  return { success: true };
});

ipcMain.handle("home", async () => {
  return await safeExecute("HOME", async () => {
    if (!isConnected) throw new Error("Modbus not connected");

    // Turn ON homing
    await client.writeCoil(COIL_HOME, true);

    return { success: true };
  });
});


ipcMain.handle("start", async () => {
  return await safeExecute("START", async () => {
    if (!isConnected) throw new Error('Modbus not connected');

    await client.writeCoil(COIL_STOP, false);
    await client.writeCoil(COIL_RESET, false);
    await client.writeCoil(COIL_START, true);
    await client.writeCoil(COIL_RETRACTION, false);

    return { startInitiated: true };
  });
});


ipcMain.handle("stop", async () => {
  return await safeExecute("STOP", async () => {
    if (!isConnected) throw new Error("Modbus not connected");

    coilState.retraction = false;
    coilState.heater = false;
    coilState.manualRet = false;
    insertionState = false; // Added
    retState = false;       // Added

    await client.writeCoil(COIL_RETRACTION, false);
    await client.writeCoil(COIL_START, false);
    await client.writeCoil(COIL_STOP, true);

    return { success: true, retraction: false };
  });
});

ipcMain.handle("reset", async () => {
  return await safeExecute("RESET", async () => {
    if (!isConnected) throw new Error('Modbus not connected');

    await client.writeCoil(COIL_RESET, true);
    await client.writeCoil(COIL_STOP, false);

    return { resetPressed: true };
  });
});

ipcMain.handle("heating", async () => {
  return await safeExecute("HEATING", async () => {
    if (!isConnected) throw new Error("Modbus not connected");

    coilState.heating = !coilState.heating;
    await client.writeCoil(COIL_HEATING, coilState.heating);

    return { heating: coilState.heating };
  });
});


ipcMain.handle("retraction", async () => {
  return await safeExecute("RETRACTION", async () => {
    if (!isConnected) throw new Error("Modbus not connected");

    // Do NOT toggle – only turn ON
    if (coilState.retraction) {
      return { success: true, retraction: true };
    }

    coilState.retraction = true;

    await client.writeCoil(COIL_RETRACTION, true);
    await client.writeCoil(COIL_STOP, false);
    await client.writeCoil(COIL_START, false);

    return { success: true, retraction: true };
  });
});


ipcMain.handle("manual", async () => {
  return await safeExecute("MANUAL-MODE", async () => {
    if (!isConnected) throw new Error('Modbus not connected');
    await client.writeCoil(COIL_MANUAL, true);
    await client.writeCoil(COIL_RET, false);
    await client.writeCoil(COIL_INSERTION, false);
    await client.writeCoil(COIL_CLAMP, false);
    await client.writeCoil(COIL_MANUAL_TARE, false);
    return { manualModeActivated: true };
  });
});

ipcMain.handle("heater", async () => {
  return await safeExecute("HEATER-ON", async () => {
    if (!isConnected) throw new Error("Modbus not connected");

    // Always turn ON, regardless of state
    coilState.heater = true;
    await client.writeCoil(COIL_HEATER, true);

    return { heater: coilState.heater };
  });
});

ipcMain.handle("heater-off", async () => {
  return await safeExecute("HEATER-OFF", async () => {
    if (!isConnected) throw new Error("Modbus not connected");

    // Always turn OFF
    coilState.heater = false;
    await client.writeCoil(COIL_HEATER, false);

    return { heater: coilState.heater };
  });
});

let clampState = false;
ipcMain.handle("clamp", async () => {
  return await safeExecute("CLAMP", async () => {
    if (!isConnected) throw new Error("Modbus not connected");

    clampState = !clampState;

    await client.writeCoil(COIL_MANUAL, true);


    await client.writeCoil(COIL_CLAMP, clampState);

    return {
      clampState: clampState ? "ON" : "OFF",
      message: `Clamp turned ${clampState ? "ON" : "OFF"}`
    };
  });
});

let insertionState = false;

ipcMain.handle("insertion", async () => {
  return await safeExecute("INSERTION", async () => {
    if (!isConnected) throw new Error("Modbus not connected");

    insertionState = !insertionState;
    if (insertionState) retState = false; // Mutual exclusivity: starting insertion stops retraction

    await client.writeCoil(COIL_MANUAL, true);
    await client.writeCoil(COIL_RET, false);
    await client.writeCoil(COIL_INSERTION, insertionState);


    return {
      insertionState: insertionState ? "ON" : "OFF",
      message: `Insertion turned ${insertionState ? "ON" : "OFF"}`
    };
  });
});

let retState = false;

ipcMain.handle("ret", async () => {
  return await safeExecute("RETRACTION_MANUAL", async () => {
    if (!isConnected) throw new Error("Modbus not connected");

    retState = !retState;
    if (retState) insertionState = false; // Mutual exclusivity: starting retraction stops insertion

    await client.writeCoil(COIL_MANUAL, true);
    await client.writeCoil(COIL_RET, retState);
    await client.writeCoil(COIL_INSERTION, false);


    return {
      retState: retState ? "ON" : "OFF",
      message: `Manual Retraction turned ${retState ? "ON" : "OFF"}`
    };
  });
});

// Add near other IPC handlers in main.js
ipcMain.handle("disable-manual-mode", async () => {
  return await safeExecute("DISABLE-MANUAL-MODE", async () => {
    if (!isConnected) throw new Error('Modbus not connected');

    // Reset local states
    insertionState = false;
    retState = false;

    // Turn off COIL_MANUAL
    await client.writeCoil(COIL_MANUAL, false);

    // Also turn off related coils
    await client.writeCoil(COIL_RET, false);
    await client.writeCoil(COIL_INSERTION, false);
    await client.writeCoil(COIL_CLAMP, false);
    await client.writeCoil(COIL_MANUAL_TARE, false);

    return { manualModeDisabled: true };
  });
});

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

ipcMain.handle("manual-tare", async () => {
  return await safeExecute("MANUAL-TARE", async () => {
    if (!isConnected) throw new Error("Modbus not connected");

    await client.writeCoil(COIL_MANUAL, true);
    await client.writeCoil(COIL_MANUAL_TARE, true);
    await delay(500);
    await client.writeCoil(COIL_MANUAL_TARE, false);

    return { tareCompleted: true };
  });
});

// Calibration: Set Mode (Normal = M10, Tare = M11, Calibrate = M12)
// Ensures mutual exclusion: turns OFF other 2 coils before turning ON selected coil
ipcMain.handle("set-calibration-mode", async (event, mode) => {
  return await safeExecute("SET-CALIBRATION-MODE", async () => {
    if (!isConnected) throw new Error("Modbus not connected");

    console.log(`[Calibration] Setting mode: ${mode}`);

    let turnOnCoil = null;
    let turnOffCoils = [];

    if (mode === 'normal') {
      turnOnCoil = COIL_CALIB_NORMAL;    // 2010 (M10)
      turnOffCoils = [COIL_CALIB_TARE, COIL_CALIB_CALIBRATE]; // 2011, 2012
    } else if (mode === 'tare') {
      turnOnCoil = COIL_CALIB_TARE;      // 2011 (M11)
      turnOffCoils = [COIL_CALIB_NORMAL, COIL_CALIB_CALIBRATE]; // 2010, 2012
    } else if (mode === 'calibrate') {
      turnOnCoil = COIL_CALIB_CALIBRATE; // 2012 (M12)
      turnOffCoils = [COIL_CALIB_NORMAL, COIL_CALIB_TARE]; // 2010, 2011
    } else {
      throw new Error(`Invalid calibration mode: ${mode}`);
    }

    // Step 1: Turn OFF the other two coils first (with inter-write delay for RS-485 stability)
    for (const coil of turnOffCoils) {
      try {
        console.log(`[Calibration] Writing coil ${coil} = false`);
        await client.writeCoil(coil, false);
        await delay(60);
      } catch (err) {
        console.warn(`[Calibration] Warning turning off coil ${coil}:`, err.message);
      }
    }

    // Step 2: Turn ON the selected coil
    console.log(`[Calibration] Writing target coil ${turnOnCoil} = true`);
    await client.writeCoil(turnOnCoil, true);
    await delay(60);

    plcState.calibrationMode = mode;
    console.log(`[Calibration] Mode ${mode} successfully written to PLC (Coil ${turnOnCoil} is ON)`);

    return { success: true, mode: plcState.calibrationMode, activeCoil: turnOnCoil };
  });
});

// Calibration: Write Weight Range to R2
ipcMain.handle("write-weight-range", async (event, value) => {
  return await safeExecute("WRITE-WEIGHT-RANGE", async () => {
    if (!isConnected) throw new Error("Modbus not connected");

    const numVal = parseInt(value, 10);
    if (isNaN(numVal) || numVal < 0 || numVal > 1000) {
      throw new Error("Weight range must be a number between 0 and 1000");
    }

    console.log(`Writing Weight Range: ${numVal} to R2`);
    await client.writeRegister(REG_WEIGHT_RANGE, numVal);
    plcState.weightRange = numVal;

    return { success: true, weightRange: numVal };
  });
});

// Read data handler
ipcMain.handle("read-data", async () => {
  return await readPLCData();
});

// Check connection status
ipcMain.handle("check-connection", () => {
  return {
    connected: isConnected,
    port: PORT,
    timestamp: new Date().toISOString()
  };
});

// Reconnect command
ipcMain.handle("reconnect", async () => {
  try {
    console.log("Attempting to reconnect...");

    await safeCloseClient();
    console.log("Closed existing connection");

    isConnected = false;

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('modbus-status', 'disconnected');
    }

    const connected = await manualConnectModbus();

    return {
      success: true,
      connected: connected,
      message: connected ? 'Reconnected successfully' : 'Failed to reconnect'
    };

  } catch (err) {
    console.error("Reconnect error:", err.message);
    return {
      success: false,
      error: err.message,
      connected: false
    };
  }
});

// ============================
// CONFIGURATION IPC HANDLERS
// ============================

// Read configuration file
ipcMain.handle("read-config-file", async () => {
  return await readConfigurations();
});

// Write configuration file
ipcMain.handle("write-config-file", async (event, configs) => {
  return await writeConfigurations(configs);
});

// Delete configuration
ipcMain.handle("delete-config-file", async (event, configName) => {
  try {
    const configs = await readConfigurations();
    const updatedConfigs = configs.filter(config => config.configName !== configName);
    return await writeConfigurations(updatedConfigs);
  } catch (error) {
    console.error('Error deleting config:', error);
    return false;
  }
});
ipcMain.handle("send-process-mode", async (event, config) => {
  return await safeExecute("SEND_PROCESS_CONFIG", async () => {
    try {
      console.log('🔧 Process mode config received:', config);

      if (!isConnected || !client.isOpen) {
        throw new Error('Modbus not connected');
      }

      // Parse configuration values
      const pathLength = parseInt(config.pathlength);
      const thresholdForce = parseFloat(config.thresholdForce); // mN
      const insertionLength = parseFloat(config.insertionLength); // mm
      const retractionLength = parseFloat(config.retractionLength); // mm

      console.log('📊 Parsed config values:', {
        pathLength: `${pathLength} mm`,
        thresholdForce: `${thresholdForce} mN`,
        insertionLength: `${insertionLength} mm`,
        retractionLength: `${retractionLength} mm`
      });

      // Validate values
      if (isNaN(pathLength) || isNaN(thresholdForce) || isNaN(retractionLength)) {
        console.error('❌ Invalid configuration values');
        return false;
      }

      const results = [];

      // 1. Write Path Length
      console.log(`📝 Writing Path Length: ${pathLength} mm to address 6000`);
      await client.writeRegister(6000, pathLength);
      await delay(150);
      console.log('✅ Path Length written to address 6000');
      results.push({ register: '6000 (D0)', value: pathLength, success: true });

      // 2. Write Threshold Force
      const thresholdForceValue = Math.round(thresholdForce);
      console.log(`📝 Writing Threshold Force: ${thresholdForceValue} mN to R150`);
      await client.writeRegister(150, thresholdForceValue);
      await delay(150);
      console.log('✅ Threshold Force written to R150');
      results.push({ register: '150 (R150)', value: thresholdForceValue, success: true });

      // 3. Write Temperature
      const insertionValue = Math.round(insertionLength); // 0.1°C
      console.log(`📝 Writing Insertion Length: ${insertionValue} to 6050`);
      await client.writeRegister(6050, insertionValue);
      await delay(150);
      console.log('✅ Insertion length written to 6050');
      results.push({ register: '6050 (D50)', value: insertionValue, success: true });

      // 4. Write Retraction Length
      const retractionValue = Math.round(retractionLength);
      console.log(`📝 Writing Retraction Stroke Length: ${retractionValue} mm to R122`);
      await client.writeRegister(122, retractionValue);
      await delay(150);
      console.log('✅ Retraction Stroke Length written to R122');
      results.push({ register: '122 (R122)', value: retractionValue, success: true });

      console.log('✅ All configuration values written');
      console.log('📋 Write results:', results);

      return true;

    } catch (error) {
      console.error('❌ Error sending process mode:', error.message);
      return false;
    }
  });
});


// ============================
// CSV LOGGING IPC
// ============================

ipcMain.handle("csv-start", async (event, config) => {
  return await startCSVLogging(config);
});

ipcMain.handle("csv-append", async (event, payload) => {
  const { data, config } = payload;
  return await appendCSVData(data, config);
});

ipcMain.handle("csv-stop", async () => {
  return await stopCSVLogging();
});
// ============================
// CSV FILE MANAGEMENT IPC HANDLERS
// ============================

ipcMain.handle("get-log-files", async () => {
  return await getLogFiles();
});

ipcMain.handle("read-log-file", async (event, filePath) => {
  return await readLogFile(filePath);
});

ipcMain.handle("delete-log-file", async (event, filePath) => {
  return await deleteLogFile(filePath);
});

console.log("save-csv handler registered");
ipcMain.handle("save-csv", async (event, { fileName, csvContent }) => {
  try {
    const downloadsPath = app.getPath("downloads");
    let safeName = (fileName || "process_log").replace(/[\\/:*?"<>|]/g, "_").trim();
    if (!safeName.toLowerCase().endsWith(".csv")) {
      safeName += ".csv";
    }

    const ext = path.extname(safeName);
    const base = path.basename(safeName, ext);
    let finalPath = path.join(downloadsPath, safeName);
    let counter = 1;

    while (fs.existsSync(finalPath)) {
      finalPath = path.join(downloadsPath, `${base} (${counter})${ext}`);
      counter++;
    }

    await fs.promises.writeFile(finalPath, '\uFEFF' + csvContent, 'utf8');
    try {
      shell.showItemInFolder(finalPath);
    } catch (e) {
      console.warn("Could not show item in folder:", e);
    }
    return { success: true, filePath: finalPath };
  } catch (err) {
    console.error("Error saving CSV to downloads:", err);
    return { success: false, error: err.message };
  }
});

console.log("save-snapshot handler registered");
ipcMain.handle("save-snapshot", async (event, { fileName, dataUrl }) => {
  try {
    const downloadsPath = app.getPath("downloads");
    let safeName = (fileName || "process_graph_snapshot").replace(/[\\/:*?"<>|]/g, "_").trim();
    if (!safeName.toLowerCase().endsWith(".png")) {
      safeName += ".png";
    }

    const ext = path.extname(safeName);
    const base = path.basename(safeName, ext);
    let finalPath = path.join(downloadsPath, safeName);
    let counter = 1;

    while (fs.existsSync(finalPath)) {
      finalPath = path.join(downloadsPath, `${base} (${counter})${ext}`);
      counter++;
    }

    const base64Data = dataUrl.replace(/^data:image\/\w+;base64,/, "");
    const buffer = Buffer.from(base64Data, "base64");

    await fs.promises.writeFile(finalPath, buffer);
    try {
      shell.showItemInFolder(finalPath);
    } catch (e) {
      console.warn("Could not show item in folder:", e);
    }
    return { success: true, filePath: finalPath };
  } catch (err) {
    console.error("Error saving snapshot to downloads:", err);
    return { success: false, error: err.message };
  }
});

// ============================
// GITHUB RELEASE & AUTO-UPDATE ENGINE
// ============================
let pendingUpdateInfo = null;
let downloadedInstallerPath = null;

function parseSemver(v) {
  if (!v) return [0, 0, 0];
  const match = String(v).match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return [0, 0, 0];
  return [parseInt(match[1], 10), parseInt(match[2], 10), parseInt(match[3], 10)];
}

function isNewerVersion(remote, local) {
  const [rMaj, rMin, rPat] = parseSemver(remote);
  const [lMaj, lMin, lPat] = parseSemver(local);
  if (rMaj !== lMaj) return rMaj > lMaj;
  if (rMin !== lMin) return rMin > lMin;
  return rPat > lPat;
}

function fetchGitHubReleases(owner, repo) {
  return new Promise((resolve, reject) => {
    function get(urlStr, maxRedirects = 5) {
      if (maxRedirects <= 0) return reject(new Error('Too many redirects'));
      const parsedUrl = new URL(urlStr);
      const headers = {
        'User-Agent': 'CTTM-Desktop-App',
        'Accept': 'application/vnd.github.v3+json'
      };
      if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) {
        headers['Authorization'] = `token ${process.env.GH_TOKEN || process.env.GITHUB_TOKEN}`;
      }

      const req = https.get(parsedUrl, { headers }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return get(res.headers.location, maxRedirects - 1);
        }

        if (res.statusCode === 404) {
          return resolve([]);
        }

        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          if (res.statusCode === 200) {
            try {
              const parsed = JSON.parse(data);
              resolve(Array.isArray(parsed) ? parsed : [parsed]);
            } catch (e) {
              reject(e);
            }
          } else {
            reject(new Error(`GitHub returned HTTP ${res.statusCode}`));
          }
        });
      });

      req.on('error', reject);
      req.setTimeout(12000, () => {
        req.destroy(new Error('Request timed out'));
      });
    }

    get(`https://api.github.com/repos/${owner}/${repo}/releases`);
  });
}

function downloadFileWithProgress(urlStr, destPath, onProgress) {
  return new Promise((resolve, reject) => {
    function get(currentUrl, maxRedirects = 5) {
      if (maxRedirects <= 0) {
        return reject(new Error('Too many redirects'));
      }
      const parsedUrl = new URL(currentUrl);
      const client = parsedUrl.protocol === 'http:' ? http : https;

      const req = client.get(parsedUrl, {
        headers: {
          'User-Agent': 'CTTM-Desktop-App'
        }
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return get(res.headers.location, maxRedirects - 1);
        }

        if (res.statusCode !== 200) {
          return reject(new Error(`Download failed with status ${res.statusCode}`));
        }

        const totalBytes = parseInt(res.headers['content-length'], 10) || 0;
        let downloadedBytes = 0;
        const fileStream = fs.createWriteStream(destPath);

        res.on('data', (chunk) => {
          downloadedBytes += chunk.length;
          if (totalBytes > 0 && onProgress) {
            const percent = (downloadedBytes / totalBytes) * 100;
            onProgress({
              percent,
              transferred: downloadedBytes,
              total: totalBytes
            });
          }
        });

        res.pipe(fileStream);

        fileStream.on('finish', () => {
          fileStream.close(() => resolve(destPath));
        });

        fileStream.on('error', (err) => {
          fs.unlink(destPath, () => { });
          reject(err);
        });
      });

      req.on('error', reject);
    }

    get(urlStr);
  });
}

async function checkForUpdatesHandler(isManual = false) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update-status', 'Checking for updates...');
  }

  const currentVersion = app.getVersion();
  console.log(`Checking for updates... Current version: ${currentVersion}`);

  try {
    const releases = await fetchGitHubReleases('noory22', 'CTTM-VD');
    const publishedReleases = releases.filter(r => !r.draft);

    if (publishedReleases.length === 0) {
      console.log('No published releases found on GitHub. Application is up to date.');
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update-status', 'latest');
      }
      return { success: true, message: 'You are using the latest version.' };
    }

    const latestRelease = publishedReleases[0];
    const rawTag = latestRelease.tag_name || latestRelease.name || '';
    const match = rawTag.match(/(\d+\.\d+\.\d+)/);
    const remoteVersion = match ? match[1] : rawTag;

    console.log(`Latest release on GitHub: ${rawTag} -> version ${remoteVersion}`);

    if (remoteVersion && isNewerVersion(remoteVersion, currentVersion)) {
      console.log(`New version found: ${remoteVersion} (current: ${currentVersion})`);

      const exeAsset = latestRelease.assets?.find(a => a.name && a.name.endsWith('.exe')) ||
        latestRelease.assets?.[0];

      pendingUpdateInfo = {
        version: remoteVersion,
        releaseName: latestRelease.name || `v${remoteVersion}`,
        releaseNotes: latestRelease.body || '',
        downloadUrl: exeAsset ? exeAsset.browser_download_url : latestRelease.html_url,
        fileName: exeAsset ? exeAsset.name : `CTTM-Setup-${remoteVersion}.exe`
      };

      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update-available', pendingUpdateInfo);
        mainWindow.webContents.send('update-status', 'Update available');
      }

      return { success: true, updateAvailable: true, version: remoteVersion };
    } else {
      console.log(`Application is up to date. (GitHub: ${remoteVersion}, Installed: ${currentVersion})`);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update-status', 'latest');
      }
      return { success: true, updateAvailable: false, message: 'You are using the latest version.' };
    }
  } catch (err) {
    console.error('Update check error, falling back to electron-updater:', err.message);

    // Fallback: try electron-updater if not in dev
    if (!isDev) {
      try {
        await autoUpdater.checkForUpdates();
        return { success: true };
      } catch (e) {
        console.error('autoUpdater fallback failed:', e.message);
      }
    }

    const errMsg = (err.message || '').toLowerCase();
    const isNetworkError = errMsg.includes('enotfound') ||
      errMsg.includes('econnrefused') ||
      errMsg.includes('etimedout') ||
      errMsg.includes('timed out');

    if (mainWindow && !mainWindow.isDestroyed()) {
      if (isNetworkError) {
        mainWindow.webContents.send('update-status', 'Error: Unable to reach GitHub. Please check your internet connection.');
      } else {
        // Any other non-fatal error treats as up to date
        console.log('Treating non-fatal update check as latest version.');
        mainWindow.webContents.send('update-status', 'latest');
      }
    }
    return { success: false, error: err.message };
  }
}
// Add handler for update progress
ipcMain.handle("get-update-progress", () => {
  // Placeholder or state return if needed
  return { success: true };
});

// -------------------------
// App lifecycle
// -------------------------
ipcMain.handle("download-update", async () => {
  autoUpdater.downloadUpdate();
  return { success: true };
});

ipcMain.handle("quit-and-install", () => {
  autoUpdater.quitAndInstall();
});

app.whenReady().then(() => {
  createWindow();

  // Check for updates on startup (with a small delay to ensure window is ready)
  if (!isDev) {
    setTimeout(() => {
      autoUpdater.checkForUpdatesAndNotify();
    }, 5000);
  }
});

// Close port when app quits
app.on('window-all-closed', () => {
  if (client.isOpen) {
    console.log("Closing Modbus connection...");
    client.close();
  }

  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

// Handle unexpected errors
process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);

  if (mainWindow && !mainWindow.isDestroyed()) {
    dialog.showErrorBox(
      'Application Error',
      `An unexpected error occurred:\n${error.message}\n\nThe application may not function correctly.`
    );
  }
});
