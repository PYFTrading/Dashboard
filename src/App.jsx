import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  CalendarDays,
  ListChecks,
  BookOpen,
  Check,
  Plus,
  Trash2,
  Lock,
  Loader2,
  LogOut,
  User,
  Zap, // Icon for Dashboard/Analysis
  AlertTriangle,
  ClipboardCheck,
  ArrowLeft,
  Coffee, // Icon for The Water Cooler
  FileText, // Icon for PYF Zine
  BarChart, // Icon for Indicators
  Shirt, // Icon for PYF Merch
  TrendingUp, // Icon for Products Section header
  Clock, // Icon for time zones
  Monitor, // Icon for PYF TV
  Clock3, // Icon for Insert Time Button
} from 'lucide-react';

// --- FIREBASE IMPORTS AND SETUP ---
import { initializeApp } from 'firebase/app';
import {
  getAuth,
  signInAnonymously,
  signInWithCustomToken,
  onAuthStateChanged,
} from 'firebase/auth';
import {
  getFirestore,
  doc,
  setDoc,
  getDoc, 
  onSnapshot,
} from 'firebase/firestore';

// Global variables provided by the environment
const appId = typeof __app_id !== 'undefined' ? __app_id : 'default-app-id';
const firebaseConfig = typeof __firebase_config !== 'undefined' ? JSON.parse(__firebase_config) : {};
const initialAuthToken = typeof __initial_auth_token !== 'undefined' ? initialAuthToken : null; 

// Gemini API setup (using placeholder key)
const apiKey = "";
const GEMINI_API_URL = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-09-2025:generateContent?key=${apiKey}`;

// Utility for exponential backoff for API calls (Firebase and Gemini)
const withRetry = async (fn, retries = 3, delay = 1000) => {
    try {
        return await fn();
    } catch (error) {
        if (retries > 0) {
            console.warn(`Retry attempt (${retries} left) after error:`, error);
            await new Promise(resolve => setTimeout(resolve, delay));
            return withRetry(fn, retries - 1, delay * 2);
        }
        throw error;
    }
};

// --- CLIENT-SIDE ENCRYPTION UTILITIES ---

// Global variable to store the derived encryption key
let cryptoKey = null;

/**
 * Derives a secure key from the user ID (used as the password) for encryption.
 * This is done using PBKDF2 (Password-Based Key Derivation Function 2).
 */
const deriveKey = async (userId) => {
    if (cryptoKey) return cryptoKey;

    const password = new TextEncoder().encode(userId);
    const salt = new TextEncoder().encode(appId); // Use app ID as salt for consistency

    const keyMaterial = await crypto.subtle.importKey(
        "raw",
        password,
        { name: "PBKDF2" },
        false,
        ["deriveKey"]
    );

    cryptoKey = await crypto.subtle.deriveKey(
        {
            name: "PBKDF2",
            salt: salt,
            iterations: 100000,
            hash: "SHA-256",
        },
        keyMaterial,
        { name: "AES-GCM", length: 256 },
        true,
        ["encrypt", "decrypt"]
    );
    return cryptoKey;
};

/**
 * Encrypts a string using the derived key (AES-GCM).
 */
const encryptNotes = async (text, userId) => {
    if (!text || !userId) return null;
    try {
        const key = await deriveKey(userId);
        const encoded = new TextEncoder().encode(text);
        const iv = crypto.getRandomValues(new Uint8Array(12)); // 12-byte IV is standard for AES-GCM

        const ciphertext = await crypto.subtle.encrypt(
            { name: "AES-GCM", iv: iv },
            key,
            encoded
        );

        // Store IV and ciphertext as Base64 strings (Firestore friendly)
        const ivBase64 = btoa(String.fromCharCode.apply(null, iv));
        const cipherBase64 = btoa(String.fromCharCode.apply(null, new Uint8Array(ciphertext)));

        return { iv: ivBase64, cipher: cipherBase64 };
    } catch (error) {
        console.error("Encryption failed:", error);
        return null;
    }
};

/**
 * Decrypts a stored object back into a string.
 */
const decryptNotes = async (encryptedObj, userId) => {
    if (!encryptedObj || !userId || !encryptedObj.iv || !encryptedObj.cipher) return '';
    try {
        const key = await deriveKey(userId);
        
        const iv = new Uint8Array(atob(encryptedObj.iv).split('').map(c => c.charCodeAt(0)));
        const cipher = new Uint8Array(atob(encryptedObj.cipher).split('').map(c => c.charCodeAt(0)));

        const plaintext = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: iv },
            key,
            cipher
        );

        return new TextDecoder().decode(plaintext);
    } catch (error) {
        console.warn("Decryption failed (Key might be wrong or data corrupted):", error);
        // Return placeholder or empty string on failure
        return '[ERROR: Could not decrypt notes. Log in again or check integrity.]';
    }
};

// --- TIME ZONE & MARKET DEFINITIONS ---
const TIME_ZONES = [
    { value: 'America/New_York', label: 'New York (EST/EDT)' },
    { value: 'America/Chicago', label: 'Chicago (CST/CDT)' },
    { value: 'America/Los_Angeles', label: 'Los Angeles (PST/PDT)' },
    { value: 'America/Phoenix', label: 'Phoenix (MST - No DST)' },
    { value: 'Asia/Tokyo', label: 'Tokyo (JST)' },
    { value: 'Europe/London', label: 'London (GMT/BST)' },
    { value: 'local', label: 'Browser Default (Auto)' },
];

const MARKET_ZONES = [
    // US Markets (NYSE/NASDAQ)
    { label: 'Your Time', timeZoneKey: 'user', market: 'US_CASH' }, 
    { label: 'NYSE/NASDAQ', timeZoneKey: 'America/New_York', market: 'US_CASH' },
    // European Markets
    { label: 'London (LSE)', timeZoneKey: 'Europe/London', market: 'LSE' },
    { label: 'Euronext', timeZoneKey: 'Europe/Paris', market: 'EURONEXT' }, 
    { label: 'XETRA (Frankfurt)', timeZoneKey: 'Europe/Berlin', market: 'XETRA' },
    // North America
    { label: 'Toronto (TSX)', timeZoneKey: 'America/Toronto', market: 'TSX' },
    // Asian Markets
    { label: 'Tokyo (TSE)', timeZoneKey: 'Asia/Tokyo', market: 'TSE' },
    { label: 'Shanghai (SSE)', timeZoneKey: 'Asia/Shanghai', market: 'SSE' },
    { label: 'Hong Kong (HKEX)', timeZoneKey: 'Asia/Hong_Kong', market: 'HKEX' },
    { label: 'Shenzhen (SZSE)', timeZoneKey: 'Asia/Shanghai', market: 'SZSE' }, 
];

/**
 * Determines if a market is open based on its time zone and standard hours.
 */
const isMarketOpen = (currentTime, marketZone) => {
    const timeZone = marketZone.timeZoneKey === 'user' ? marketZone.userTimeZone : marketZone.timeZoneKey;
    
    if (!timeZone || timeZone === 'local') return false; 

    const options = {
        hour: 'numeric',
        minute: 'numeric',
        weekday: 'long',
        timeZone: timeZone,
        hour12: false,
    };
    
    const formatter = new Intl.DateTimeFormat('en-US', options);
    const parts = formatter.formatToParts(currentTime);
    
    let hour = 0;
    let minute = 0;
    let weekdayName = '';

    for (const part of parts) {
        if (part.type === 'hour') hour = parseInt(part.value, 10);
        if (part.type === 'minute') minute = parseInt(part.value, 10);
        if (part.type === 'weekday') weekdayName = part.value;
    }
    
    const isTradingDay = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'].includes(weekdayName);
    if (!isTradingDay) {
        return false;
    }

    const currentMinutes = hour * 60 + minute;
    
    let openMinutes, closeMinutes, closeMinutesAfterBreak;

    switch (marketZone.market) {
        case 'US_CASH':
            openMinutes = 570; // 9:30 AM
            closeMinutes = 960; // 4:00 PM
            return currentMinutes >= openMinutes && currentMinutes < closeMinutes;

        case 'LSE':
        case 'EURONEXT':
        case 'XETRA':
            openMinutes = 480; // 8:00 AM
            closeMinutes = 1050; // 4:30 PM
            return currentMinutes >= openMinutes && currentMinutes < closeMinutes;
            
        case 'TSX':
            openMinutes = 570; // 9:30 AM
            closeMinutes = 960; // 4:00 PM
            return currentMinutes >= openMinutes && currentMinutes < closeMinutes;

        case 'TSE':
            openMinutes = 540; // 9:00 AM
            closeMinutes = 690; // 11:30 AM
            closeMinutesAfterBreak = 900; // 3:00 PM
            return (currentMinutes >= openMinutes && currentMinutes < closeMinutes) ||
                   (currentMinutes >= 750 && currentMinutes < closeMinutesAfterBreak); // 12:30 PM start

        case 'SSE':
        case 'SZSE':
            openMinutes = 570; // 9:30 AM
            closeMinutes = 690; // 11:30 AM
            closeMinutesAfterBreak = 900; // 3:00 PM
            return (currentMinutes >= openMinutes && currentMinutes < closeMinutes) ||
                   (currentMinutes >= 780 && currentMinutes < closeMinutesAfterBreak); // 1:00 PM start

        case 'HKEX':
            openMinutes = 570; // 9:30 AM
            closeMinutes = 720; // 12:00 PM
            closeMinutesAfterBreak = 960; // 4:00 PM
            return (currentMinutes >= openMinutes && currentMinutes < closeMinutes) ||
                   (currentMinutes >= 780 && currentMinutes < closeMinutesAfterBreak); // 1:00 PM start

        default:
            return false; 
    }
};


// --- DATE UTILITIES ---

const getFormattedDate = (date) => {
  return new Date(date.getTime() - (date.getTimezoneOffset() * 60000)).toISOString().split('T')[0]; // YYYY-MM-DD
};

const getMonthStart = (date) => {
  return new Date(date.getFullYear(), date.getMonth(), 1);
};

const getMonthEnd = (date) => {
  return new Date(date.getFullYear(), date.getMonth() + 1, 0);
};

// --- CONSTANTS ---
const VIEWS = {
  LOGIN: 'login',
  APP: 'app',
};

const TAB = {
  JOURNAL: 'journal',
  CHECKLIST: 'checklist',
};

// --- DEFAULT TRADING CHECKLIST ITEMS ---
const DEFAULT_TRADING_CHECKLIST = [
    // Morning Checklist 
    { text: "Morning routine complete (Meditation, Exercise, Nutrition)", completed: false, section: "Morning Checklist" },
    { text: "Check overnight news and global markets", completed: false, section: "Morning Checklist" },
    { text: "Review yesterday's trade log/notes / Trading journal review", completed: false, section: "Morning Checklist" },
    { text: "Trading plan and strategy review", completed: false, section: "Morning Checklist" },
    { text: "Set daily profit/loss limits", completed: false, section: "Morning Checklist" },
    { text: "Prep workstation (monitors, water, coffee)", completed: false, section: "Morning Checklist" },
    { text: "Test trading platform & internet connection", completed: false, section: "Morning Checklist" },
    
    // Pre-Market Research 
    { text: "Markets Overview and Trading Bias", value: '', type: 'input', section: "Pre-Market Research" },
    { text: "Identify Current Trend (High/Low/Sideways Structure)", value: '', type: 'input', section: "Pre-Market Research" }, 
    { text: "Record Previous Day Settlement Price", value: '', type: 'input', section: "Pre-Market Research" },
    
    { text: "Review Volume Metrics", value: '', type: 'input', section: "Pre-Market Research" },
    { text: "Review Open Interest Metrics", value: '', type: 'input', section: "Pre-Market Research" },

    // UPDATED: High/Low fields split onto individual lines
    { text: "Mark Previous Week High", value: '', type: 'input', section: "Pre-Market Research" },
    { text: "Mark Previous Week Low", value: '', type: 'input', section: "Pre-Market Research" },
    { text: "Mark 3-Day High", value: '', type: 'input', section: "Pre-Market Research" },
    { text: "Mark 3-Day Low", value: '', type: 'input', section: "Pre-Market Research" },
    { text: "Mark Previous Day High", value: '', type: 'input', section: "Pre-Market Research" },
    { text: "Mark Previous Day Low", value: '', type: 'input', section: "Pre-Market Research" },

    { text: "Record 10-Day Moving Average Price", value: '', type: 'input', section: "Pre-Market Research" },
    { text: "Record 20-Day Moving Average Price", value: '', type: 'input', section: "Pre-Market Research" },
    { text: "Record 50-Day Moving Average Price", value: '', type: 'input', section: "Pre-Market Research" },
    { text: "Identify key chart patterns (Flags, Triangles, etc.)", value: '', type: 'input', section: "Pre-Market Research" },
    { text: "Build a list of high-conviction trade setups", value: '', type: 'input', section: "Pre-Market Research" }, 

    // Trade Entry (UPDATED to use input fields)
    { text: "Trade setup confidence (1-5)", value: '', type: 'input', section: "Trade Entry" },
    { text: "Entry price", value: '', type: 'input', section: "Trade Entry" },
    { text: "Profit target", value: '', type: 'input', section: "Trade Entry" },
    { text: "Stop price", value: '', type: 'input', section: "Trade Entry" },
    { text: "Reward-to-Risk Ratio (R:R)", value: '', type: 'input', section: "Trade Entry" },
    { text: "Risk relative to account size (%)", value: '', type: 'input', section: "Trade Entry" },
    { text: "Result (W/L/BE)", value: '', type: 'input', section: "Trade Entry" },

    // Post-Market Checklist
    { text: "Review all executed trades (Screen-shots, metrics, context)", completed: false, section: "Post-Market Checklist" },
    { text: "Update trading journal with final post-trade analysis", completed: false, section: "Post-Market Checklist" },
    { text: "Review performance against daily/weekly goals", completed: false, section: "Post-Market Checklist" },
    { text: "Identify 1-2 key areas for improvement tomorrow", completed: false, section: "Post-Market Checklist" },
    { text: "Get plenty of rest (Turn off screens/blue light, disconnect)", completed: false, section: "Post-Market Checklist" },
    
    // Trading Psychology Resources
    { text: "Don't overtrade (lockout account/risk settings)", completed: false, section: "Trading Psychology Resources" },
    { text: "Don't trade impulsively", completed: false, section: "Trading Psychology Resources" },
    { text: "Don't trade out of FOMO", completed: false, section: "Trading Psychology Resources" },
    { text: "Don't trade angry", completed: false, section: "Trading Psychology Resources" },
    { text: "Read one chapter of a trading psychology book", completed: false, section: "Trading Psychology Resources" },
    { text: "Perform 5 minutes of mindful breathing", completed: false, section: "Trading Psychology Resources" },
    { text: "Re-read the trading plan's risk management section", completed: false, section: "Trading Psychology Resources" },
];

// NEW CONSTANT: Product List for quick reference
const PRODUCTS_LIST = {
  "CME Equity Futures": [
    "E-mini S&P 500 (ES)",
    "Micro E-mini S&P (MES)*",
    "E-mini NASDAQ 100 (NQ)",
    "Micro E-mini NASDAQ 100 (MNQ)*",
    "E-mini Russell 2000 (RTY)",
    "Micro E-mini Russell 2000 (M2K)*",
    "Nikkei NKD (NKD)",
    "Micro Bitcoin (MBT)*",
    "Micro Ether (MET)*"
  ],
  "CME Foreign Exchange Futures": [
    "Australian $ (6A)",
    "British Pound (6B)",
    "Canadian $ (6C)",
    "Euro FX (6E)",
    "Japanese Yen (6J)",
    "Swiss Franc (6S)",
    "E-mini Euro FX (E7)",
    "Micro Euro FX (M6E)*",
    "Micro AUD/USD (M6A)*",
    "Mexican Peso (6M)*",
    "New Zealand $ (6N)",
    "Micro GBP/USD (M6B)"
  ],
  "CME Agricultural Futures": [
    "Lean Hogs (HE)",
    "Live Cattle (LE)"
  ],
  "CME NYMEX Futures": [
    "Crude Oil (CL)",
    "E-mini Crude Oil (QM)",
    "Natural Gas (NG)",
    "E-mini Natural Gas (QG)",
    "Micro Crude Oil (MCL)*",
    "RBOB Gasoline (RB)",
    "Heating Oil (HO)",
    "Platinum (PL)",
    "Micro Henry Hub Natural Gas (MNG)"
  ],
  "CME CBOT Agricultural Futures": [
    "Corn (ZC)",
    "Wheat (ZW)",
    "Soybeans (ZS)",
    "Soybean Meal (ZM)",
    "Soybean Oil (ZL)"
  ],
  "CME CBOT Equity Futures": [
    "Mini-DOW (YM)",
    "Micro Mini-DOW (MYM)*"
  ],
  "CME CBOT Financial/Interest Rate Futures": [
    "2-Year Note (ZT)",
    "5-Year Note (ZF)",
    "10-Year Note (ZN)",
    "10-Year Ultra-Note (TN)",
    "30-Year Bond (ZB)",
    "Ultra-Bond (UB)"
  ],
  "CME COMEX Futures": [
    "Gold (GC)",
    "Silver (SI)",
    "Copper (HG)",
    "Micro Gold (MGC)*",
    "Micro Silver (SIL)*",
    "Micro Copper (MHG)"
  ]
};


// --- MAIN APP COMPONENT ---

const App = () => {
  // --- STATE ---
  const [activeView, setActiveView] = useState(VIEWS.LOGIN);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [userId, setUserId] = useState(null);
  const [db, setDb] = useState(null);
  const [auth, setAuth] = useState(null);
  const [isAuthLoading, setIsAuthLoading] = useState(true);
  const [currentTime, setCurrentTime] = useState(new Date()); 
  
  // Profile State 
  const [userTimeZone, setUserTimeZone] = useState('America/Phoenix'); // Default to Phoenix, AZ
  const [isProfileLoading, setIsProfileLoading] = useState(true);

  // App-specific state
  const [selectedDate, setSelectedDate] = useState(new Date());
  const [currentMonth, setCurrentMonth] = useState(new Date());
  const [activeTab, setActiveTab] = useState(TAB.JOURNAL);
  const [journalEntry, setJournalEntry] = useState('');
  const [checklist, setChecklist] = useState([]);
  const [traderNotes, setTraderNotes] = useState('');
  const [indicators, setIndicators] = useState('');
  const [selectedProducts, setSelectedProducts] = useState({}); 
  const [isLoadingData, setIsLoadingData] = useState(false);
  const [saveStatus, setSaveStatus] = useState(null); 
  
  // Dashboard Analysis State
  const [dashboardAnalysis, setDashboardAnalysis] = useState(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analysisError, setAnalysisError] = useState(null);
  
  // Navigation State 
  const [mainView, setMainView] = useState('daily'); 
  
  // Ref for the Journal textarea to manage cursor position (NEW)
  const journalRef = useRef(null); 
  
  // Mock Login State 
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginError, setLoginError] = useState('');
  const [mockMessage, setMockMessage] = useState(null); 

  // --- CLOCK EFFECT ---
  useEffect(() => {
    const timer = setInterval(() => {
      setCurrentTime(new Date());
    }, 1000);
    return () => clearInterval(timer);
  }, []);
  
  // --- FIRESTORE UTILITIES ---

  const getDataPath = (date) => {
    if (!userId) return null;
    const dateId = getFormattedDate(date);
    return doc(db, 
        `artifacts/${appId}/users/${userId}/dailyData`, 
        dateId
    );
  };
  
  // NEW: Path for user profile settings
  const getProfilePath = (uid) => {
      if (!db || !uid) return null;
      return doc(db, `artifacts/${appId}/users/${uid}/settings`, 'profile');
  };
  
  // NEW: Save User Profile Settings (Time Zone)
  const saveProfileSettings = useCallback(async (uid, settings) => {
      if (!db || !uid) return;
      const profileRef = getProfilePath(uid);
      try {
          await withRetry(() => setDoc(profileRef, settings, { merge: true }));
      } catch (error) {
          console.error("Error saving profile settings:", error);
      }
  }, [db]);


  // UPDATED: Saves encrypted notes and all other data
  const saveData = useCallback(async (entry, items, notes, indicators, products) => {
    if (!db || !userId) {
      console.warn("Firestore not ready or user not logged in.");
      return;
    }
    setSaveStatus('saving');
    const dataRef = getDataPath(selectedDate);
    
    // Encrypt Trader Notes before saving
    const encryptedNotes = await encryptNotes(notes, userId);

    const dataToSave = {
      journalEntry: entry,
      checklist: items,
      traderNotes: encryptedNotes, // Save ENCRYPTED notes
      indicators: indicators,
      selectedProducts: products, 
      lastUpdated: new Date().toISOString(),
      dateId: getFormattedDate(selectedDate),
    };

    try {
        await withRetry(() => setDoc(dataRef, dataToSave, { merge: false }));
        setSaveStatus('saved');
    } catch (error) {
        console.error("Error saving document:", error);
        setSaveStatus('error');
    }
    
    const timer = setTimeout(() => setSaveStatus(null), 2000);
    return () => clearTimeout(timer);
  }, [db, userId, selectedDate, indicators, selectedProducts, checklist, journalEntry]);


  // --- FIREBASE INITIALIZATION AND AUTHENTICATION ---

  useEffect(() => {
    // 1. Initialize Firebase
    try {
      const app = initializeApp(firebaseConfig);
      const firestore = getFirestore(app);
      const authInstance = getAuth(app);
      setDb(firestore);
      setAuth(authInstance);

      // 2. Initial Sign-in (Custom Token or Anonymous)
      const handleSignIn = async () => {
        if (initialAuthToken) {
          await withRetry(() => signInWithCustomToken(authInstance, initialAuthToken));
        } else {
          await withRetry(() => signInAnonymously(authInstance));
        }
      };
      
      handleSignIn().catch(err => {
        console.error("Firebase Auth Error:", err);
        setLoginError("Could not connect to service. Check console for details.");
      });

      // 3. Auth State Listener
      const unsubscribe = onAuthStateChanged(authInstance, (user) => {
        setIsAuthLoading(false);
        if (user) {
          setUserId(user.uid);
          // Initialize crypto key derivation early
          deriveKey(user.uid).catch(console.error); 
          setIsAuthenticated(true);
          setActiveView(VIEWS.APP);
        } else {
          setUserId(null);
          setIsAuthenticated(false);
          setActiveView(VIEWS.LOGIN);
        }
      });

      return () => unsubscribe();
    } catch (e) {
      console.error("Failed to initialize Firebase:", e);
      setIsAuthLoading(false);
      setLoginError("Firebase initialization failed.");
    }
  }, []);
  
  // --- PROFILE SETTINGS LISTENER (Runs once after auth) ---
  useEffect(() => {
      if (!db || !userId || !isAuthenticated) return;

      setIsProfileLoading(true);

      const profileRef = getProfilePath(userId);
      
      const unsubscribeProfile = onSnapshot(profileRef, (docSnap) => {
          if (docSnap.exists()) {
              const data = docSnap.data();
              if (data.userTimeZone) {
                  setUserTimeZone(data.userTimeZone);
              }
          } else {
              // If no profile exists, save the default Phoenix, AZ setting
              saveProfileSettings(userId, { userTimeZone: 'America/Phoenix' });
          }
          setIsProfileLoading(false);
      }, (error) => {
          console.error("Error listening to profile settings:", error);
          setIsProfileLoading(false);
      });

      return () => unsubscribeProfile();
  }, [db, userId, isAuthenticated, saveProfileSettings]);

  // --- REAL-TIME DATA LISTENER (onSnapshot) ---

  useEffect(() => {
    if (!db || !userId || !isAuthenticated) return;

    setIsLoadingData(true);
    
    const dataRef = getDataPath(selectedDate);
    
    // Subscribe to changes for the selected date
    const unsubscribe = onSnapshot(dataRef, async (docSnap) => {
      if (docSnap.exists()) {
        const data = docSnap.data();
        setJournalEntry(data.journalEntry || '');
        
        // Decrypt Trader Notes
        if (data.traderNotes && userId) {
            const decryptedNotes = await decryptNotes(data.traderNotes, userId);
            setTraderNotes(decryptedNotes);
        } else {
            setTraderNotes('');
        }
        
        // Load Checklist and other items
        const loadedChecklist = (data.checklist || []).map(item => {
            if (item.type !== 'input' && item.completed === undefined) {
                return { ...item, completed: false };
            }
            if (item.type === 'input' && item.value === undefined) {
                 return { ...item, value: '' };
            }
            return item;
        });
        setChecklist(loadedChecklist);
        setIndicators(data.indicators || ''); 
        setSelectedProducts(data.selectedProducts || {}); 
      } else {
        // Clear data for dates with no entry
        setJournalEntry('');
        setTraderNotes('');
        setIndicators('');
        setSelectedProducts({}); 
        
        setChecklist(DEFAULT_TRADING_CHECKLIST);
      }
      setIsLoadingData(false);
    }, (error) => {
      console.error("Error listening to document:", error);
      setIsLoadingData(false);
    });

    return () => unsubscribe();
  }, [db, userId, isAuthenticated, selectedDate]);


  // --- GEMINI ANALYSIS LOGIC (UPDATED TO OMIT NOTES) ---
  const fetchAndAnalyzeData = useCallback(async () => {
    if (!db || !userId) return;

    setDashboardAnalysis(null);
    setAnalysisError(null);
    setIsAnalyzing(true);

    try {
        // 1. Aggregate Data for the last 7 days
        const endDate = new Date();
        const startDate = new Date(endDate);
        startDate.setDate(endDate.getDate() - 6); 

        let aggregatedData = [];
        let currentDate = new Date(startDate);
        
        while (currentDate <= endDate) {
            const dateId = getFormattedDate(currentDate);
            const dataRef = getDataPath(currentDate);
            
            const docSnap = await withRetry(() => getDoc(dataRef));
            if (docSnap.exists()) {
                const data = docSnap.data();
                
                // --- TRADER NOTES ARE EXPLICITLY OMITTED FOR PRIVACY PER USER REQUEST ---
                const notesForAnalysis = 'OMITTED_FOR_PRIVACY';
                // Previous decryption block removed here.
                
                const completionItems = (data.checklist || []).filter(i => i.completed !== undefined);
                const totalTasks = completionItems.length;
                const completedTasks = completionItems.filter(i => i.completed).length;
                
                const inputData = (data.checklist || [])
                    .filter(i => i.type === 'input' && i.value)
                    .map(i => `${i.text}: ${i.value}`);
                
                aggregatedData.push({
                    date: dateId, 
                    journalSummary: (data.journalEntry || '').substring(0, 100) + ((data.journalEntry || '').length > 100 ? '...' : ''),
                    traderNotes: notesForAnalysis, // Set to placeholder string
                    indicators: data.indicators ? data.indicators.substring(0, 100) + '...' : 'N/A', 
                    products: data.selectedProducts ? Object.keys(data.selectedProducts).join(', ') : 'N/A', 
                    checklistCompliance: totalTasks > 0 ? `${Math.round((completedTasks / totalTasks) * 100)}%` : 'N/A',
                    preTradeDataLogged: inputData.join('; ').substring(0, 400) + (inputData.join('; ').length > 400 ? '...' : ''),
                });
            }
            currentDate.setDate(currentDate.getDate() + 1);
        }

        if (aggregatedData.length === 0) {
            setAnalysisError("No journal data found for the last 7 days to perform analysis.");
            setIsAnalyzing(false);
            return;
        }

        // 2. Prepare Prompt (UPDATED PROMPT)
        const systemPrompt = `You are a professional Trading Performance Analyst. Your task is to review the user's trading journal data from the last 7 days, focusing on checklist compliance (execution of routine tasks), input data logged (technical and trade entry preparation), journal summary, the logged Indicators, and the daily selected Products. 
        **NOTE: Trader Notes have been omitted for privacy. Base psychological analysis ONLY on the Journal Summary.** Provide a concise, three-section analysis in Markdown:
1.  **Compliance & Technical Readiness**: Summarize the checklist completion consistency. Comment specifically on the consistency of the logged pre-market metrics, trade entry data (confidence, R:R, result), indicator logging, and product watchlist focus.
2.  **Psychology & Behavior**: Identify recurring themes, emotional states, or positive/negative behavioral patterns based on the **Journal Summary** provided for each day.
3.  **Actionable Focus**: Suggest 2-3 specific, actionable steps for the user to focus on in the next week to improve their trading and logging discipline.

The data is provided below. Analyze it thoroughly.`;

        const userQuery = `Analyze the following trading data:\n\n${JSON.stringify(aggregatedData, null, 2)}`;
        
        // 3. Call Gemini API
        const payload = {
            contents: [{ parts: [{ text: userQuery }] }],
            systemInstruction: { parts: [{ text: systemPrompt }] },
        };
        
        const response = await withRetry(() => fetch(GEMINI_API_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        }));

        const result = await response.json();
        const text = result.candidates?.[0]?.content?.parts?.[0]?.text;

        if (text) {
            setDashboardAnalysis(text);
        } else {
            setAnalysisError("Gemini analysis failed or returned empty content.");
            console.error("Gemini API Error Response:", result);
        }

    } catch (error) {
        console.error("Full analysis process error:", error);
        setAnalysisError("Failed to communicate with the analysis service. Check console.");
    } finally {
        setIsAnalyzing(false);
    }
  }, [db, userId, getDataPath]);


  // --- HANDLERS ---
  
  // Handler for mock authentication actions
  const handleMockAction = (action) => {
    let message = "";
    setLoginError(null); // Clear login error if present
    if (action === 'forgot') {
        message = "Feature Simulated: The app uses single-sign-on/anonymous authentication from the environment. Password reset is not available.";
    } else if (action === 'register') {
        message = "Feature Simulated: Account creation is automatic using anonymous sign-in from the environment. Your time zone is set to Phoenix, AZ by default and can be changed in the Profile.";
    }
    setMockMessage(message);
    setTimeout(() => setMockMessage(null), 5000); // Clear message after 5 seconds
  };

  const handleDateChange = (date) => {
    setSelectedDate(date);
    setActiveTab(TAB.JOURNAL);
  };
  
  // Handlers for persistence (simplified to call saveData with all current states)
  const handleJournalChange = (e) => {
    const newEntry = e.target.value;
    setJournalEntry(newEntry);
    saveData(newEntry, checklist, traderNotes, indicators, selectedProducts); 
  };
  
  const handleTraderNotesChange = (e) => {
    const newNotes = e.target.value;
    setTraderNotes(newNotes);
    saveData(journalEntry, checklist, newNotes, indicators, selectedProducts); 
  };
  
  const handleIndicatorsChange = (e) => {
    const newIndicators = e.target.value;
    setIndicators(newIndicators);
    saveData(journalEntry, checklist, traderNotes, newIndicators, selectedProducts);
  };
  
  const handleProductToggle = (productId) => {
      const newSelectedProducts = { ...selectedProducts };
      if (newSelectedProducts[productId]) {
          delete newSelectedProducts[productId];
      } else {
          newSelectedProducts[productId] = true;
      }
      setSelectedProducts(newSelectedProducts);
      saveData(journalEntry, checklist, traderNotes, indicators, newSelectedProducts);
  };


  const handleChecklistToggle = (index) => {
    const newChecklist = checklist.map((item, i) =>
      i === index ? { ...item, completed: !item.completed } : item
    );
    setChecklist(newChecklist);
    saveData(journalEntry, newChecklist, traderNotes, indicators, selectedProducts); 
  };
  
  const handleInputChange = (index, newValue) => {
    const newChecklist = checklist.map((item, i) =>
        i === index ? { ...item, value: newValue } : item
    );
    setChecklist(newChecklist);
    saveData(journalEntry, newChecklist, traderNotes, indicators, selectedProducts);
  };

  const handleAddChecklistItem = () => {
    const newItemText = prompt('Enter new custom task:');
    if (newItemText && newItemText.trim()) {
      const defaultSection = DEFAULT_TRADING_CHECKLIST[0].section;
      const section = prompt(`Enter section name (e.g., ${defaultSection}, Pre-Market Research, etc.). Leave blank for '${defaultSection}':`) || defaultSection;
      
      const trimmedSection = section.trim();
      let newItem;

      if (trimmedSection === 'Pre-Market Research' || trimmedSection === 'Trade Entry') {
         newItem = { text: newItemText.trim(), value: '', type: 'input', section: trimmedSection };
      } else {
         newItem = { text: newItemText.trim(), completed: false, section: trimmedSection };
      }
      
      const newChecklist = [...checklist, newItem];
      setChecklist(newChecklist);
      saveData(journalEntry, newChecklist, traderNotes, indicators, selectedProducts); 
    }
  };

  const handleRemoveChecklistItem = (index) => {
    if (window.confirm("Are you sure you want to remove this item?")) {
        const newChecklist = checklist.filter((_, i) => i !== index);
        setChecklist(newChecklist);
        saveData(journalEntry, newChecklist, traderNotes, indicators, selectedProducts); 
    }
  };

  const handleLoginSubmit = (e) => {
    e.preventDefault();
    setLoginError('Authentication successful. Redirecting...');
    setTimeout(() => {
      if(isAuthenticated) setActiveView(VIEWS.APP);
    }, 1000); 
  };
  
  const handleLogout = () => {
    if (auth) {
      auth.signOut();
    }
  }

  // --- NEW: Time Stamp Function ---
  const insertCurrentTime = () => {
    const textarea = journalRef.current;
    if (!textarea || !userTimeZone) return;

    // Get current time formatted to the user's selected time zone
    const timeOptions = {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
        timeZone: userTimeZone
    };
    const timeStamp = new Date().toLocaleTimeString('en-US', timeOptions);
    const newEntry = `[${timeStamp} ${userTimeZone.split('/')[1] || userTimeZone}] `; // Format: [HH:mm:ss TIMEZONE]

    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;

    const newJournalEntry = 
        journalEntry.substring(0, start) + 
        newEntry + 
        journalEntry.substring(end);

    setJournalEntry(newJournalEntry);
    
    // Automatically save the updated entry
    saveData(newJournalEntry, checklist, traderNotes, indicators, selectedProducts);

    // Set cursor position after the inserted text (React requires setting selection *after* state update)
    setTimeout(() => {
        if (journalRef.current) {
            journalRef.current.selectionStart = start + newEntry.length;
            journalRef.current.selectionEnd = start + newEntry.length;
        }
    }, 0);
  };

  // --- CALENDAR RENDER LOGIC ---

  const Calendar = useMemo(() => {
    const startOfMonth = getMonthStart(currentMonth);
    const endOfMonth = getMonthEnd(currentMonth);
    const startDay = startOfMonth.getDay(); // 0 (Sun) to 6 (Sat)
    const daysInMonth = endOfMonth.getDate();

    const dateCells = [];
    const todayFormatted = getFormattedDate(new Date());

    // Fill leading empty cells
    for (let i = 0; i < startDay; i++) {
      dateCells.push(<div key={`empty-${i}`} className="p-2 text-center text-gray-400"></div>);
    }

    // Fill day cells
    for (let i = 1; i <= daysInMonth; i++) {
      const day = new Date(currentMonth.getFullYear(), currentMonth.getMonth(), i);
      const dayFormatted = getFormattedDate(day);
      const isSelected = dayFormatted === getFormattedDate(selectedDate);
      const isToday = dayFormatted === todayFormatted;
      
      dateCells.push(
        <button
          key={i}
          onClick={() => handleDateChange(day)}
          className={`
            p-2 rounded-full font-semibold transition-colors
            ${isSelected 
              ? 'bg-blue-600 text-white shadow-lg' 
              : isToday 
                ? 'bg-blue-100 text-blue-700 hover:bg-blue-200' 
                : 'text-gray-700 hover:bg-gray-100'
            }
          `}
        >
          {i}
        </button>
      );
    }

    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

    return (
      <div className="p-4 bg-white/90 backdrop-blur-sm rounded-xl shadow-lg border border-gray-100">
        {/* Month Navigation */}
        <div className="flex justify-between items-center mb-4">
          <button 
            onClick={() => setCurrentMonth(new Date(currentMonth.getFullYear(), currentMonth.getMonth() - 1, 1))}
            className="p-2 text-blue-600 hover:bg-gray-50 rounded-full transition-colors"
          >
            &lt;
          </button>
          <h3 className="text-xl font-bold text-gray-800">
            {currentMonth.toLocaleString('default', { month: 'long', year: 'numeric' })}
          </h3>
          <button
            onClick={() => setCurrentMonth(new Date(currentMonth.getFullYear(), currentMonth.getMonth() + 1, 1))}
            className="p-2 text-blue-600 hover:bg-gray-50 rounded-full transition-colors"
          >
            &gt;
          </button>
        </div>

        {/* Day Names */}
        <div className="grid grid-cols-7 text-center text-sm font-medium text-gray-500 mb-2">
          {dayNames.map(day => <span key={day}>{day}</span>)}
        </div>

        {/* Calendar Grid */}
        <div className="grid grid-cols-7 gap-1">
          {dateCells}
        </div>
      </div>
    );
  }, [currentMonth, selectedDate, handleDateChange]);

  // NEW Component: Indicators Section
  const IndicatorsSection = () => (
    <div className="p-4 bg-white/90 backdrop-blur-sm rounded-xl shadow-lg border border-gray-100">
        <h3 className="text-lg font-bold text-gray-800 mb-2 flex items-center">
            <BarChart className="w-5 h-5 mr-2 text-blue-600" />
            Indicators
        </h3>
        <textarea
            value={indicators}
            onChange={handleIndicatorsChange}
            rows="5"
            placeholder="Enter key indicators for your analysis (e.g., VWAP, RSI, MACD readings)&#10;&#10;Use line breaks for multiple items."
            className="w-full p-2 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500 transition duration-150 resize-none text-gray-800 text-sm"
        ></textarea>
    </div>
  );

  // UPDATED Component: Products Section with Checkboxes
  const ProductsSection = () => {
    
    // Utility to extract a reliable ID from the product string (e.g., 'ES', 'M6E')
    const getProductId = (product) => {
        const match = product.match(/\((.*?)\)/);
        // If a code exists, use it; otherwise, use a cleaned version of the name
        return match ? match[1].replace('*', '') : product.replace(/[^a-zA-Z0-9]/g, ''); 
    };

    return (
      <div className="p-4 bg-white/90 backdrop-blur-sm rounded-xl shadow-lg border border-gray-100">
          <h3 className="text-lg font-bold text-gray-800 mb-3 flex items-center">
              <TrendingUp className="w-5 h-5 mr-2 text-blue-600" />
              Select Products Traded:
          </h3>
          <div className="space-y-4 max-h-[400px] overflow-y-auto pr-2">
              {Object.entries(PRODUCTS_LIST).map(([category, products]) => (
                  <div key={category} className="border-b border-gray-200 pb-2">
                      <h4 className="font-semibold text-gray-700 text-md mb-1">{category}</h4>
                      <ul className="list-none space-y-0.5 pl-0 text-sm text-gray-600">
                          {products.map((product) => {
                              const productId = getProductId(product);
                              const isChecked = !!selectedProducts[productId];

                              return (
                                  <li key={productId} className="flex items-center hover:bg-gray-100 p-1 -mx-1 rounded transition-colors">
                                      <input
                                          id={`product-${productId}`}
                                          type="checkbox"
                                          checked={isChecked}
                                          onChange={() => handleProductToggle(productId)}
                                          className="form-checkbox h-4 w-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500 mr-2 shrink-0 cursor-pointer"
                                      />
                                      <label htmlFor={`product-${productId}`} className={`text-gray-800 flex-grow truncate cursor-pointer ${isChecked ? 'line-through text-gray-500' : ''}`}>
                                          {product}
                                      </label>
                                  </li>
                              );
                          })}
                      </ul>
                  </div>
              ))}
              <p className="text-xs text-gray-500 pt-2">
                  *Micro products are noted with an asterisk.
              </p>
          </div>
      </div>
    );
  };


  // --- TIME ZONE RENDERING HELPER (UPDATED TO USE userTimeZone) ---
  const renderTime = (marketZone) => {
    const { label, timeZoneKey, market } = marketZone;
    
    // Determine the actual time zone to use:
    const actualTimeZone = timeZoneKey === 'user' ? userTimeZone : timeZoneKey;
    
    // Pass the userTimeZone to the marketZone object for isMarketOpen calculation
    const currentMarketZone = { ...marketZone, userTimeZone: userTimeZone }; 
    
    const options = {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
      timeZone: actualTimeZone === 'local' ? undefined : actualTimeZone
    };
    
    const locale = 'en-US';
    let timeString;
    try {
        timeString = currentTime.toLocaleTimeString(locale, options);
    } catch (e) {
        timeString = '---:---:---';
    }
    
    // Determine market status and corresponding classes
    const status = isMarketOpen(currentTime, currentMarketZone);
    
    let bgColor, textColor, statusText;

    if (!market || marketZone.timeZoneKey === 'user') {
        // 'Your Time' or unassigned market (still checks status based on US Equity logic in isMarketOpen)
        statusText = status === true ? 'OPEN' : 'CLOSED';
        bgColor = status === true ? 'bg-green-100/70' : 'bg-red-100/70';
        textColor = status === true ? 'text-green-700' : 'text-red-700';
    } else if (status === true) {
        // Market Open (Green)
        bgColor = 'bg-green-100/70';
        textColor = 'text-green-700';
        statusText = 'OPEN';
    } else {
        // Market Closed (Red)
        bgColor = 'bg-red-100/70';
        textColor = 'text-red-700';
        statusText = 'CLOSED';
    }


    return (
        <div className={`text-center p-2 rounded-lg border shadow-sm ${bgColor} ${market ? 'border-transparent' : 'border-gray-200'}`}>
            <p className="text-xs font-semibold text-gray-600 mb-1 flex items-center justify-center">
                <Clock className="w-3 h-3 mr-1" />
                {label}
            </p>
            <p className="text-lg font-mono font-bold" style={{ color: textColor }}>
                {timeString}
            </p>
            {market && (
                <p className={`text-xs font-bold mt-1 px-1 rounded-full ${status === true ? 'bg-green-600 text-white' : 'bg-red-600 text-white'}`}>
                    {statusText}
                </p>
            )}
        </div>
    );
  };


  // --- RENDER COMPONENTS ---

  const RenderLogin = () => (
    <div className="min-h-screen flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white/90 backdrop-blur-sm p-8 rounded-2xl shadow-2xl border border-gray-100">
        <div className="text-center mb-8">
          <Lock className="w-12 h-12 text-blue-600 mx-auto mb-3" />
          
          <img 
            src="https://i.ibb.co/tZ5Xg97/PYF-Trading-Co-Logo.png" 
            alt="PYF Trading Co" 
            style={{ width: '200px', height: '200px' }} 
            className="mx-auto mb-3" 
          />
          
          <p className="text-sm text-gray-500 mt-1">
            Sign in to access your journal and checklist.
          </p>
        </div>
        
        {isAuthLoading ? (
            <div className="flex justify-center py-4">
                <Loader2 className="animate-spin text-blue-500 w-8 h-8" />
                <p className="ml-3 text-gray-600">Connecting to Service...</p>
            </div>
        ) : (
            <form onSubmit={handleLoginSubmit} className="space-y-6">
                <div>
                    <label htmlFor="email" className="block text-sm font-medium text-gray-700">
                        Email (Mock)
                    </label>
                    <input
                        id="email"
                        type="email"
                        required
                        value={loginEmail}
                        onChange={(e) => setLoginEmail(e.target.value)}
                        className="mt-1 block w-full px-4 py-2 border border-gray-300 rounded-lg shadow-sm focus:ring-blue-500 focus:border-blue-500 transition duration-150"
                        placeholder="user@example.com"
                    />
                </div>
                <div>
                    <label htmlFor="password" className="block text-sm font-medium text-gray-700">
                        Password (Mock)
                    </label>
                    <input
                        id="password"
                        type="password"
                        required
                        value={loginPassword}
                        onChange={(e) => setLoginPassword(e.target.value)}
                        className="mt-1 block w-full px-4 py-2 border border-gray-300 rounded-lg shadow-sm focus:ring-blue-500 focus:border-blue-500 transition duration-150"
                        placeholder="••••••••"
                    />
                    
                    {/* Forgot Password Link */}
                    <div className="text-right mt-2">
                        <button
                            type="button"
                            onClick={() => handleMockAction('forgot')}
                            className="text-xs font-medium text-blue-600 hover:text-blue-500 transition-colors"
                        >
                            Forgot Password?
                        </button>
                    </div>
                </div>
                
                {/* Display Login Error or Mock Message */}
                {(loginError || mockMessage) && (
                    <p className={`text-sm font-medium p-3 rounded-lg border ${
                        loginError 
                            ? 'text-red-600 bg-red-50 border-red-200' 
                            : 'text-gray-600 bg-yellow-50 border-yellow-200'
                    }`}>
                        {loginError || mockMessage}
                    </p>
                )}

                <div>
                    <button
                        type="submit"
                        disabled={isAuthLoading}
                        className="w-full flex justify-center py-3 px-4 border border-transparent rounded-lg shadow-lg text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500 transition duration-150 ease-in-out disabled:opacity-50"
                    >
                        Sign In
                    </button>
                </div>
                
                {/* Registration Link */}
                <div className="text-center mt-4">
                    <p className="text-sm text-gray-600">
                        Don't have an account?{' '}
                        <button
                            type="button"
                            onClick={() => handleMockAction('register')}
                            className="font-medium text-blue-600 hover:text-blue-500 transition-colors"
                        >
                            Register now
                        </button>
                    </p>
                </div>
            </form>
        )}
      </div>
    </div>
  );
  
  // Component: Wrapper for the daily content
  const DailyPlannerContent = () => (
    <div className="space-y-6">
        
        {/* 1. Date Display Block (UPDATED with Clock) */}
        <div className="p-6 bg-white/90 backdrop-blur-sm rounded-xl shadow-lg border border-gray-100">
            <h1 className="text-2xl sm:text-3xl font-bold text-gray-800 mb-2 flex items-center">
              <CalendarDays className="w-7 h-7 mr-2 text-blue-600" />
              Your Day: {selectedDate.toDateString()}
            </h1>
            
            {/* Time Zone Clocks Container (UPDATED TO 10 ZONES) */}
            <div className="mt-4 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 border-t pt-4 border-gray-200">
                {MARKET_ZONES.map(zone => (
                    <React.Fragment key={zone.label}>
                        {renderTime(zone)}
                    </React.Fragment>
                ))}
            </div>
            
            <p className="text-gray-500 text-sm mt-4">
              {isLoadingData ? 'Loading daily data...' : 'Daily data loaded successfully.'}
            </p>
          </div>
          
        {/* 2. Standalone Dashboard Section */}
        <DashboardView />

        {/* 3. Tabs for Journal / Checklist */}
        <div className="flex space-x-1 bg-gray-200/90 backdrop-blur-sm p-1 rounded-xl shadow-inner">
            <button
              onClick={() => setActiveTab(TAB.JOURNAL)}
              className={`flex-1 flex items-center justify-center py-2 px-4 rounded-lg font-medium transition-all duration-200 ${
                activeTab === TAB.JOURNAL ? 'bg-white shadow-md text-blue-600' : 'text-gray-600 hover:text-blue-500'
              }`}
            >
              <BookOpen className="w-5 h-5 mr-2" /> Daily Journal
            </button>
            <button
              onClick={() => setActiveTab(TAB.CHECKLIST)}
              className={`flex-1 flex items-center justify-center py-2 px-4 rounded-lg font-medium transition-all duration-200 ${
                activeTab === TAB.CHECKLIST ? 'bg-white shadow-md text-blue-600' : 'text-gray-600 hover:text-blue-500'
              }`}
            >
              <ListChecks className="w-5 h-5 mr-2" /> Trader's Checklist
            </button>
          </div>

        {/* 4. Content Based on Tab */}
        {activeTab === TAB.JOURNAL && <JournalEditor />}
        {activeTab === TAB.CHECKLIST && <ChecklistManager />}
        
        {/* 5. Status Indicator for daily logging */}
        <div className="h-4 text-center text-sm font-medium">
            {saveStatus === 'saving' && <p className="text-yellow-600 flex items-center justify-center"><Loader2 className="w-4 h-4 mr-1 animate-spin" /> Saving...</p>}
            {saveStatus === 'saved' && <p className="text-green-600 flex items-center justify-center"><Check className="w-4 h-4 mr-1" /> Saved!</p>}
            {saveStatus === 'error' && <p className="text-red-600">Save Error. Check console.</p>}
        </div>
    </div>
  );
  
  // Component: User Profile View (UPDATED for Time Zone Setting)
  const ProfileView = () => {
    const [tempTimeZone, setTempTimeZone] = useState(userTimeZone);
    const [isSaving, setIsSaving] = useState(false);
    const [saveMessage, setSaveMessage] = useState(null);
    
    useEffect(() => {
        setTempTimeZone(userTimeZone);
    }, [userTimeZone]);

    const handleTimeZoneSave = async () => {
        if (!userId) return;
        setIsSaving(true);
        setSaveMessage(null);
        
        await saveProfileSettings(userId, { userTimeZone: tempTimeZone });

        // Update the reactive state immediately after successful save
        setUserTimeZone(tempTimeZone); 

        setIsSaving(false);
        setSaveMessage('Time Zone saved successfully!');
        setTimeout(() => setSaveMessage(null), 3000);
    };

    return (
        <div className="p-4 sm:p-6 bg-white/90 backdrop-blur-sm rounded-xl shadow-lg border border-gray-100 min-h-full">
            <div className="flex justify-between items-center border-b pb-4 mb-6">
                <h1 className="text-3xl font-bold text-gray-800 flex items-center">
                    <User className="w-7 h-7 mr-2 text-blue-600" />
                    My Profile & Settings
                </h1>
                <button 
                    onClick={() => setMainView('daily')}
                    className="flex items-center text-sm font-medium text-gray-600 hover:text-blue-600 p-2 rounded-lg transition-colors"
                >
                    <ArrowLeft className="w-4 h-4 mr-1" /> Back to Planner
                </button>
            </div>
            
            <div className="space-y-8">
                {/* Account Details */}
                <div className="p-6 bg-gray-50 rounded-xl border border-gray-200">
                    <h2 className="text-xl font-semibold mb-3 text-gray-700 flex items-center">
                        <Lock className="w-5 h-5 mr-2 text-red-500" /> Account Information
                    </h2>
                    <div className="space-y-2 text-sm">
                        <p className="font-medium text-gray-800">
                            Authentication Status: 
                            <span className="ml-2 px-3 py-1 rounded-full bg-green-100 text-green-700 font-bold">
                                Authenticated
                            </span>
                        </p>
                        <p className="text-gray-600 break-all">
                            <span className="font-semibold text-gray-800 block sm:inline">Unique User ID:</span> 
                            <span className="ml-1 break-words">{userId || 'Loading...'}</span>
                        </p>
                        <p className="text-xs text-gray-500 pt-2">
                            Note: This application uses secure, environment-based anonymous or custom token authentication.
                        </p>
                    </div>
                </div>
                
                {/* Time Zone Settings (NEW) */}
                <div className="p-6 bg-gray-50 rounded-xl border border-gray-200">
                    <h2 className="text-xl font-semibold mb-3 text-gray-700 flex items-center">
                        <Clock className="w-5 h-5 mr-2 text-blue-500" /> Time Zone Settings
                    </h2>
                    <p className="text-sm text-gray-600 mb-4">
                        Select your preferred time zone for the "Your Time" clock on the Daily Planner page.
                    </p>
                    
                    <div className="flex flex-col space-y-3">
                        <label htmlFor="timezone-select" className="block text-sm font-medium text-gray-700">
                            Select Time Zone
                        </label>
                        <select
                            id="timezone-select"
                            value={tempTimeZone}
                            onChange={(e) => setTempTimeZone(e.target.value)}
                            className="block w-full px-4 py-2 border border-gray-300 rounded-lg shadow-sm focus:ring-blue-500 focus:border-blue-500 transition duration-150"
                        >
                            {TIME_ZONES.map(tz => (
                                <option key={tz.value} value={tz.value}>
                                    {tz.label}
                                </option>
                            ))}
                        </select>
                        
                        <button
                            onClick={handleTimeZoneSave}
                            disabled={isSaving || tempTimeZone === userTimeZone}
                            className="w-full flex justify-center py-2 px-4 border border-transparent rounded-lg shadow-md text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 transition duration-150 ease-in-out disabled:opacity-50 mt-2"
                        >
                            {isSaving ? <Loader2 className="w-5 h-5 mr-2 animate-spin" /> : <Check className="w-5 h-5 mr-2" />}
                            {isSaving ? 'Saving...' : 'Save Time Zone'}
                        </button>
                        {saveMessage && (
                            <p className="text-sm text-green-600 bg-green-50 p-2 rounded-lg text-center">{saveMessage}</p>
                        )}
                    </div>
                </div>
                
                {/* Logout Button */}
                <div className="pt-4 border-t border-gray-200">
                    <button
                        onClick={handleLogout}
                        className="w-full flex items-center justify-center py-3 px-4 border border-transparent rounded-lg shadow-lg text-sm font-medium text-white bg-red-600 hover:bg-red-700 transition duration-150 ease-in-out"
                    >
                        <LogOut className="w-5 h-5 mr-3" /> Sign Out of Account
                    </button>
                </div>
            </div>
        </div>
    );
  };

  const JournalEditor = () => (
    <div className="bg-white/90 backdrop-blur-sm p-6 rounded-xl shadow-lg border border-gray-100">
      <h2 className="text-xl font-semibold mb-4 text-gray-700 flex justify-between items-center">
        Daily Journal Entry
        <button
            onClick={insertCurrentTime}
            className="flex items-center text-sm font-medium text-blue-600 hover:text-white hover:bg-blue-600 transition-colors py-1.5 px-3 rounded-lg border border-blue-600 hover:border-transparent"
            title={`Insert current time in ${userTimeZone.split('/')[1] || userTimeZone}`}
        >
            <Clock3 className="w-4 h-4 mr-1" />
            Time Stamp
        </button>
      </h2>
      <textarea
        // Attach the ref here
        ref={journalRef} 
        value={journalEntry}
        onChange={handleJournalChange}
        rows="12"
        placeholder="Record your thoughts and reflections. Use the Time Stamp button to mark important moments. This automatically saves as you type..."
        className="w-full p-4 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500 transition duration-150 resize-none text-gray-800"
      ></textarea>
    </div>
  );

  const ChecklistManager = () => {
    // Group checklist items by section
    const groupedChecklist = checklist.reduce((acc, item) => {
      const section = item.section || 'Uncategorized';
      if (!acc[section]) {
        acc[section] = [];
      }
      acc[section].push(item);
      return acc;
    }, {});

    const sectionOrder = [
        "Morning Checklist", 
        "Pre-Market Research", 
        "Trade Entry", 
        "Post-Market Checklist", 
        "Trading Psychology Resources"
    ];

    const orderedSections = sectionOrder.filter(section => groupedChecklist[section])
        .concat(Object.keys(groupedChecklist).filter(section => !sectionOrder.includes(section)));

    return (
      <div className="bg-white/90 backdrop-blur-sm p-6 rounded-xl shadow-lg border border-gray-100">
        <h2 className="text-xl font-semibold mb-6 text-gray-700">Trader's Daily Workflow</h2>
        
        {/* Add New Item Button (FUNCTIONAL) */}
        <div className="mb-6">
          <button
            onClick={handleAddChecklistItem}
            className="w-full flex items-center justify-center py-3 px-4 border border-transparent rounded-lg shadow-md text-sm font-medium text-white bg-green-500 hover:bg-green-600 transition duration-150 ease-in-out"
          >
            <Plus className="w-5 h-5 mr-2" /> Add Custom Task
          </button>
        </div>

        {/* Structured Checklist List */}
        <div className="space-y-8">
            {orderedSections.length === 0 && (
                <div className="text-center text-gray-500 py-4 border-2 border-dashed border-gray-200 rounded-lg bg-white/70">
                    No tasks for this day. Click "Add Custom Task" to create one!
                </div>
            )}

            {orderedSections.map(section => (
                <div key={section}>
                    <h3 className="text-lg font-bold text-gray-800 border-b pb-1 mb-3">
                        {section}
                    </h3>
                    <ul className="space-y-3">
                        {groupedChecklist[section].map((item, index) => {
                          const isInput = item.type === 'input';
                          const itemIndex = checklist.indexOf(item); // Get the global index

                          return (
                          <li
                            key={index}
                            // Adjust class for input fields to ensure proper alignment
                            className={`flex justify-between p-3 rounded-lg transition-all border ${
                              item.completed ? 'bg-green-50/70 border-green-200' : 'bg-gray-50/70 border-gray-200'
                            } ${isInput ? 'flex-col sm:flex-row sm:items-center bg-gray-50/70' : 'items-center'}`}
                          >
                            {/* Task Text / Label */}
                            <div 
                                className={`flex items-center flex-grow ${isInput ? 'w-full mb-2 sm:mb-0' : 'cursor-pointer'}`} 
                                onClick={isInput ? null : () => handleChecklistToggle(itemIndex)}
                            >
                                {/* Checkbox Element for non-input items */}
                                {!isInput && (
                                    <div 
                                        className={`w-6 h-6 rounded-full border-2 flex items-center justify-center shrink-0 mr-3 transition-colors ${
                                            item.completed 
                                                ? 'bg-green-500 border-green-500' 
                                                : 'bg-white border-gray-300 hover:bg-gray-100'
                                        }`}
                                    >
                                        {item.completed && <Check className="w-4 h-4 text-white" />}
                                    </div>
                                )}
                                <span className={`text-gray-800 text-sm font-medium break-words ${item.completed ? 'line-through text-gray-500' : ''} ${isInput ? 'font-semibold' : ''}`}>
                                    {item.text}
                                </span>
                            </div>

                            {/* Input Field for Pre-Market Research and Trade Entry items */}
                            {isInput ? (
                                <input
                                    type="text"
                                    value={item.value || ''}
                                    onChange={(e) => handleInputChange(itemIndex, e.target.value)}
                                    placeholder="Log data..."
                                    className="w-full sm:w-1/2 p-2 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500 text-sm text-gray-700 bg-white shadow-inner"
                                />
                            ) : null}
                            
                            {/* Remove Button */}
                            <button
                              onClick={() => handleRemoveChecklistItem(itemIndex)}
                              className="ml-4 p-2 rounded-full text-red-500 hover:bg-red-100 transition-colors shrink-0"
                              title="Remove task"
                            >
                              <Trash2 className="w-5 h-5" />
                            </button>
                          </li>
                        );})}
                    </ul>
                </div>
            ))}
        </div>
        
        {/* Trader Notes Area (ENCRYPTED) */}
        <div className="mt-8 pt-6 border-t border-gray-200">
            <h3 className="text-xl font-semibold mb-4 text-gray-700 flex items-center">
                Trader Notes Area
                <Lock className="w-4 h-4 ml-2 text-red-500" title="Encrypted" />
                <span className="text-xs font-normal text-red-500 ml-1">(Private)</span>
            </h3>
            <textarea
                value={traderNotes}
                onChange={handleTraderNotesChange}
                rows="6"
                placeholder="Use this space for private execution comments, emotional state review, and end-of-day critique. Your notes are securely encrypted before saving."
                className="w-full p-4 border border-red-300 rounded-lg focus:ring-red-500 focus:border-red-500 transition duration-150 resize-none text-gray-800 bg-red-50/50"
            ></textarea>
        </div>
      </div>
    );
  };
  
  const DashboardView = () => {

    return (
        <div className="bg-white/90 backdrop-blur-sm p-6 rounded-xl shadow-lg border border-gray-100 min-h-[400px]">
            <h2 className="text-2xl font-bold mb-6 text-purple-700 flex items-center">
                <Zap className="w-6 h-6 mr-2" /> Performance Analysis Dashboard (Last 7 Days)
            </h2>
            
            {isAnalyzing && (
                <div className="flex flex-col items-center justify-center h-full min-h-[300px] py-12 text-gray-600">
                    <Loader2 className="w-10 h-10 animate-spin text-purple-500 mb-3" />
                    <p className="text-lg font-medium">Analyzing your trading data with Gemini...</p>
                    <p className="text-sm mt-1">This may take a moment as it aggregates entries for the last 7 days.</p>
                </div>
            )}

            {analysisError && (
                <div className="flex flex-col items-center justify-center h-full min-h-[300px] py-12 text-red-600 bg-red-50 rounded-lg border border-red-200">
                    <AlertTriangle className="w-10 h-10 mb-3" />
                    <p className="text-lg font-medium">Analysis Error</p>
                    <p className="text-sm mt-1 text-center px-4">{analysisError}</p>
                </div>
            )}
            
            {!isAnalyzing && !analysisError && dashboardAnalysis && (
                <div className="prose max-w-none text-gray-800">
                    {/* Render the markdown analysis from Gemini */}
                    <div className="p-4 bg-purple-50 rounded-lg border border-purple-200 mb-4 flex items-center">
                        <ClipboardCheck className="w-6 h-6 text-purple-600 mr-3 shrink-0" />
                        <p className="text-sm text-purple-700 font-semibold">
                            Analysis complete. Review your insights below to refine your strategy.
                        </p>
                    </div>
                    {/* Basic Markdown rendering by converting lines */}
                    <pre className="whitespace-pre-wrap font-sans text-sm p-4 bg-gray-50 border border-gray-200 rounded-lg">
                        {dashboardAnalysis}
                    </pre>
                    <button
                        onClick={fetchAndAnalyzeData}
                        className="mt-6 w-full flex items-center justify-center py-2 px-4 border border-transparent rounded-lg shadow-md text-sm font-medium text-white bg-purple-600 hover:bg-purple-700 transition duration-150 ease-in-out disabled:opacity-50"
                        disabled={isAnalyzing}
                    >
                        {isAnalyzing ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Zap className="w-4 h-4 mr-2" />}
                        {isAnalyzing ? 'Re-Analyzing...' : 'Refresh Analysis'}
                    </button>
                </div>
            )}
            
            {!isAnalyzing && !analysisError && !dashboardAnalysis && (
                 <div className="flex flex-col items-center justify-center h-full min-h-[300px] py-12 text-gray-600 border-2 border-dashed border-purple-200 rounded-lg">
                    <Zap className="w-10 h-10 text-purple-400 mb-3" />
                    <p className="text-lg font-medium">Generate Your First Performance Report</p>
                    <p className="text-sm mt-1 mb-4 text-center px-4">Click the button below to analyze your historical journal data.</p>
                     <button
                        onClick={fetchAndAnalyzeData}
                        className="flex items-center justify-center py-2 px-4 border border-transparent rounded-lg shadow-md text-sm font-medium text-white bg-purple-600 hover:bg-purple-700 transition duration-150 ease-in-out"
                    >
                        <Zap className="w-4 h-4 mr-2" /> Start Analysis
                    </button>
                </div>
            )}
        </div>
    );
  };
  
  // NEW Component: PYF Zine (Newsfeed) View - Placeholder
  const PYFZineView = () => (
    <div className="p-4 sm:p-6 bg-white/90 backdrop-blur-sm rounded-xl shadow-lg border border-gray-100 min-h-full">
        <div className="flex justify-between items-center border-b pb-4 mb-6">
            <h1 className="text-3xl font-bold text-gray-800 flex items-center">
                <FileText className="w-7 h-7 mr-2 text-blue-600" />
                PYF Zine: Financial News Digest
            </h1>
        </div>
        <div className="flex flex-col items-center justify-center h-full min-h-[300px] py-12 text-gray-600 border-2 border-dashed border-gray-200 rounded-lg">
            <FileText className="w-10 h-10 text-blue-400 mb-3" />
            <p className="text-lg font-medium">Financial news digest coming soon...</p>
            <p className="text-sm mt-1 text-center px-4">
                This page will feature a curated, Gemini-powered summary of key market and economic headlines.
            </p>
        </div>
    </div>
  );
  
  // NEW Component: The Water Cooler (Social) View - Placeholder
  const WaterCoolerView = () => (
    <div className="p-4 sm:p-6 bg-white/90 backdrop-blur-sm rounded-xl shadow-lg border border-gray-100 min-h-full">
        <div className="flex justify-between items-center border-b pb-4 mb-6">
            <h1 className="text-3xl font-bold text-gray-800 flex items-center">
                <Coffee className="w-7 h-7 mr-2 text-blue-600" />
                The Water Cooler
            </h1>
        </div>
        <div className="flex flex-col items-center justify-center h-full min-h-[300px] py-12 text-gray-600 border-2 border-dashed border-gray-200 rounded-lg">
            <Coffee className="w-10 h-10 text-blue-400 mb-3" />
            <p className="text-lg font-medium">Social media feed coming soon...</p>
            <p className="text-sm mt-1 text-center px-4">
                This page will be a real-time feed for users to share market bias and commentary.
            </p>
        </div>
    </div>
  );
  
  // NEW Component: PYF TV (YouTube) View - Placeholder 
  const PYFTVView = () => (
    <div className="p-4 sm:p-6 bg-white/90 backdrop-blur-sm rounded-xl shadow-lg border border-gray-100 min-h-full">
        <div className="flex justify-between items-center border-b pb-4 mb-6">
            <h1 className="text-3xl font-bold text-gray-800 flex items-center">
                <Monitor className="w-7 h-7 mr-2 text-blue-600" />
                PYF TV
            </h1>
        </div>
        <div className="flex flex-col items-center justify-center h-full min-h-[300px] py-12 text-gray-600 border-2 border-dashed border-gray-200 rounded-lg">
            <Monitor className="w-10 h-10 text-blue-400 mb-3" />
            <p className="text-lg font-medium">PYF YouTube content coming soon...</p>
            <p className="text-sm mt-1 text-center px-4">
                This area will feature embedded trading video content and livestreams.
            </p>
        </div>
    </div>
  );
  
  // NEW Component: PYF Merch View (Sample Store)
  const PYFMerchView = () => {
      // Mock merchandise data
      const merchItems = [
          { id: 1, name: "Discipline Tee", price: 35.00, imageUrl: "https://placehold.co/400x300/F0F4FF/1E40AF?text=Discipline+Tee", description: "Wear your edge. 100% cotton." },
          { id: 2, name: "Risk Management Hoodie", price: 65.00, imageUrl: "https://placehold.co/400x300/F0F4FF/1E40AF?text=Risk+Mgmt+Hoodie", description: "Oversized hoodie for cold market days." },
          { id: 3, name: "Trading Desk Mug", price: 18.00, imageUrl: "https://placehold.co/400x300/F0F4FF/1E40AF?text=Trading+Mug", description: "For coffee and tears." },
          { id: 4, name: "Candlestick Snapback", price: 25.00, imageUrl: "https://placehold.co/400x300/F0F4FF/1E40AF?text=Candlestick+Hat", description: "Keep the sun out of your monitors." },
      ];

      return (
        <div className="p-4 sm:p-6 bg-white/90 backdrop-blur-sm rounded-xl shadow-lg border border-gray-100 min-h-full">
            <div className="flex justify-between items-center border-b pb-4 mb-6">
                <h1 className="text-3xl font-bold text-gray-800 flex items-center">
                    <Shirt className="w-7 h-7 mr-2 text-blue-600" />
                    PYF Merch Store
                </h1>
            </div>
            
            <p className="text-gray-600 mb-6">
                Welcome to the official PYF Merch store! Gear up with items designed for the disciplined trader.
            </p>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
                {merchItems.map(item => (
                    <div key={item.id} className="bg-gray-50/70 border border-gray-200 rounded-xl shadow-md overflow-hidden">
                        <img 
                            src={item.imageUrl} 
                            alt={item.name} 
                            className="w-full h-48 object-cover object-center"
                            onError={(e) => { e.target.onerror = null; e.target.src = "https://placehold.co/400x300/cccccc/333333?text=Image+Missing"; }}
                        />
                        <div className="p-4">
                            <h3 className="text-lg font-bold text-gray-800">{item.name}</h3>
                            <p className="text-sm text-gray-500 mb-3">{item.description}</p>
                            <div className="flex justify-between items-center">
                                <span className="text-xl font-extrabold text-blue-600">${item.price.toFixed(2)}</span>
                                <button
                                    className="px-4 py-2 text-sm font-semibold rounded-lg text-white bg-blue-600 hover:bg-blue-700 transition-colors shadow-lg"
                                    // Removed alert() as per instructions
                                    onClick={() => console.log(`Simulated: Added ${item.name} to cart!`)} 
                                >
                                    Buy Now
                                </button>
                            </div>
                        </div>
                    </div>
                ))}
            </div>

            <p className="text-sm text-gray-500 pt-6 text-center mt-6 border-t border-gray-200">
                (This is a sample store simulation. No real transactions will be processed.)
            </p>
        </div>
      );
  };
  

  const RenderApp = () => (
    <div className="min-h-screen p-4 sm:p-8 flex flex-col lg:flex-row gap-8">
      {/* Sidebar: Calendar & Navigation */}
      <div className="lg:w-96 shrink-0">
        <div className="sticky top-8 space-y-6">
          {/* User Info / Header */}
          <div className="flex justify-between items-center p-4 bg-white/90 backdrop-blur-sm rounded-xl shadow-lg border border-gray-100">
            <div className="flex items-center space-x-3">
              <User className="w-6 h-6 text-blue-500" />
              <div className="text-sm">
                <p className="font-semibold text-gray-900">Welcome Back</p>
                <p className="text-xs text-gray-500 truncate w-40" title={userId}>
                  User ID: {userId ? `${userId.substring(0, 8)}...` : 'Loading...'}
                </p>
              </div>
            </div>
          </div>

          {/* NEW: Navigation Buttons */}
          <div className="flex flex-col space-y-3 p-4 bg-white/90 backdrop-blur-sm rounded-xl shadow-lg border border-gray-100">
              
              {/* Daily Planner Button */}
              <button 
                  onClick={() => setMainView('daily')}
                  className={`flex items-center p-3 rounded-lg font-semibold transition-colors ${
                      mainView === 'daily' ? 'bg-blue-100 text-blue-700 shadow-sm' : 'text-gray-700 hover:bg-gray-100'
                  }`}
              >
                  <CalendarDays className="w-5 h-5 mr-3 text-blue-500" /> Daily Planner
              </button>
              
              {/* PYF Zine Button */}
               <button 
                  onClick={() => setMainView('pyfzine')}
                  className={`flex items-center p-3 rounded-lg font-semibold transition-colors ${
                      mainView === 'pyfzine' ? 'bg-blue-100 text-blue-700 shadow-sm' : 'text-gray-700 hover:bg-gray-100'
                  }`}
              >
                  <FileText className="w-5 h-5 mr-3 text-blue-500" /> PYF Zine
              </button>
              
              {/* The Water Cooler Button */}
               <button 
                  onClick={() => setMainView('watercooler')}
                  className={`flex items-center p-3 rounded-lg font-semibold transition-colors ${
                      mainView === 'watercooler' ? 'bg-blue-100 text-blue-700 shadow-sm' : 'text-gray-700 hover:bg-gray-100'
                  }`}
              >
                  <Coffee className="w-5 h-5 mr-3 text-blue-500" /> The Water Cooler
              </button>
              
              {/* PYF TV Button */}
               <button 
                  onClick={() => setMainView('pyftv')}
                  className={`flex items-center p-3 rounded-lg font-semibold transition-colors ${
                      mainView === 'pyftv' ? 'bg-blue-100 text-blue-700 shadow-sm' : 'text-gray-700 hover:bg-gray-100'
                  }`}
              >
                  <Monitor className="w-5 h-5 mr-3 text-blue-500" /> PYF TV
              </button>
              
              {/* PYF Merch Button */}
               <button 
                  onClick={() => setMainView('pyfmerch')}
                  className={`flex items-center p-3 rounded-lg font-semibold transition-colors ${
                      mainView === 'pyfmerch' ? 'bg-blue-100 text-blue-700 shadow-sm' : 'text-gray-700 hover:bg-gray-100'
                  }`}
              >
                  <Shirt className="w-5 h-5 mr-3 text-blue-500" /> PYF Merch
              </button>
              
              {/* Profile Button */}
              <button 
                  onClick={() => setMainView('profile')}
                  className={`flex items-center p-3 rounded-lg font-semibold transition-colors ${
                      mainView === 'profile' ? 'bg-blue-100 text-blue-700 shadow-sm' : 'text-gray-700 hover:bg-gray-100'
                  }`}
              >
                  <User className="w-5 h-5 mr-3 text-blue-500" /> My Profile
              </button>
          </div>

          {/* Planner Side Content (Only visible in 'daily' view for focus) */}
          {mainView === 'daily' && (
            <>
                {Calendar}
                <IndicatorsSection />
                <ProductsSection />
            </>
          )}

        </div>
      </div>

      {/* Main Content Area: Switches between Planner and other Views */}
      <div className="flex-grow">
        {mainView === 'daily' 
            ? <DailyPlannerContent /> 
            : mainView === 'profile' 
                ? <ProfileView /> 
                : mainView === 'pyfzine'
                    ? <PYFZineView />
                    : mainView === 'watercooler'
                        ? <WaterCoolerView />
                        : mainView === 'pyftv'
                            ? <PYFTVView />
                            : mainView === 'pyfmerch'
                                ? <PYFMerchView />
                                : <DailyPlannerContent /> // Default fallback
        }
      </div>
    </div>
  );


  // --- MAIN RENDER ---

  return (
    <div className="font-sans antialiased min-h-screen">
      <style>{`
        /* Custom font import for better look */
        @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700;800&display=swap');
        .font-sans { font-family: 'Inter', sans-serif; }
        
        /* Smaller text for checklist items due to the large number of tasks */
        .space-y-3 li .text-sm {
            font-size: 0.875rem; /* Default text-sm */
            line-height: 1.25rem;
        }
        @media (max-width: 640px) {
             .space-y-3 li .text-sm {
                font-size: 0.8rem; /* Slightly smaller on mobile */
            }
        }
      `}</style>
      
      {/* Global Background Container (Globe/Candlestick Chart) */}
      <div 
        className="fixed inset-0 w-full h-full bg-cover bg-center bg-fixed" 
        style={{ 
            backgroundImage: "url('https://placehold.co/1920x1080/0A1B30/4C69A1?text=Globe+Candlestick+Chart')",
            backgroundSize: 'cover',
            backgroundPosition: 'center',
            filter: 'brightness(0.6)' /* Darken the background slightly for readability */
        }}
      >
        {/* Semi-transparent overlay to ensure readability on top of the image */}
        <div className="fixed inset-0 bg-black bg-opacity-30"></div>
      </div>

      {/* Global Loading Spinner for Initial Auth */}
      {isAuthLoading && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center flex-col">
          <Loader2 className="animate-spin text-blue-400 w-12 h-12" />
          <p className="mt-3 text-lg font-semibold text-white">Starting Application...</p>
        </div>
      )}
      
      {/* Render the appropriate view */}
      {activeView === VIEWS.LOGIN && <RenderLogin />}
      {activeView === VIEWS.APP && <RenderApp />}
    </div>
  );
};

export default App;
