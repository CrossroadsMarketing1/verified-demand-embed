(function() {
    'use strict';
    
    // Build fingerprint for deployment verification
    var BUILD_ID = 'vd-1768322557';
    var VERSION = '2.2.0';
    var BUILD_TIMESTAMP = 1768322557;
    console.log('[VD] embed build: ' + BUILD_ID + ' version: ' + VERSION);
    
    var VD = {
        build: { id: BUILD_ID, version: VERSION, timestamp: BUILD_TIMESTAMP },
        config: {},
        visitorId: null,
        sessionId: null,
        debug: false,
        initialized: false,
        triggersFound: 0,
        
        // Demand Event Engine state
        demandEventQueue: [],
        demandFlushTimer: null,
        vehicleViewTimes: {},  // Track time spent per vehicle
        vehicleViewCounts: {},  // Track view counts per vehicle
        sessionUnlockAttempts: [],  // Track unlock attempts in session
        viewportObserver: null,
        
        // P1 Hardening: SPA navigation state
        lastUrl: null,
        navigationListenersAttached: false,
        injectedCTAIds: {},  // Track injected CTAs by element ID for idempotency
        
        log: function(msg, data) {
            if (this.debug && typeof console !== 'undefined') {
                if (data) {
                    console.log('[VD Debug] ' + msg, data);
                } else {
                    console.log('[VD Debug] ' + msg);
                }
            }
        },
        
        // P1 Hardening: Non-blocking analytics with timeout
        trackAsync: function(eventType, data, timeout) {
            var self = this;
            timeout = timeout || 3000;  // Default 3s timeout
            
            // Fire and forget - don't block on response
            var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
            var timeoutId = null;
            
            if (controller) {
                timeoutId = setTimeout(function() {
                    controller.abort();
                    self.log('[Analytics] Request timed out after ' + timeout + 'ms');
                }, timeout);
            }
            
            var fetchOptions = {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    public_key: this.config.publicKey,
                    event_type: eventType,
                    visitor_id: this.visitorId,
                    session_id: this.sessionId,
                    page_url: window.location.href,
                    referrer: document.referrer || null,
                    data: data || {}
                })
            };
            
            if (controller) {
                fetchOptions.signal = controller.signal;
            }
            
            fetch(this.config.apiUrl + '/api/public/track', fetchOptions)
                .then(function(r) { 
                    if (timeoutId) clearTimeout(timeoutId);
                    return r.json(); 
                })
                .then(function(d) {
                    self.log('[Analytics] Tracked: ' + eventType, d);
                })
                .catch(function(err) {
                    if (timeoutId) clearTimeout(timeoutId);
                    // Silently ignore errors - analytics should never break the page
                    if (err.name !== 'AbortError') {
                        self.log('[Analytics] Error (non-blocking): ' + err.message);
                    }
                });
        },
        
        init: function(options) {
            if (this.initialized) {
                this.log('Already initialized, skipping');
                return;
            }
            
            this.config = options || {};
            this.debug = this.config.debug === true || this.config.debug === 'true';
            
            this.log('=== Verified Demand Embed Script Loaded ===');
            this.log('Public key: ' + (this.config.publicKey ? this.config.publicKey.substring(0, 8) + '...' : 'NOT SET - please add data-public-key'));
            this.log('Offer ID: ' + (this.config.offerId || 'NOT SET - please add data-offer-id'));
            this.log('API URL: ' + this.config.apiUrl);
            this.log('Debug mode: ' + this.debug);
            
            if (!this.config.publicKey) {
                console.warn('[VD] Warning: No public key configured. Add data-public-key to your script tag.');
                return;
            }
            
            this.visitorId = this.getOrCreateVisitorId();
            this.sessionId = this.getOrCreateSessionId();
            this.log('Visitor ID: ' + this.visitorId);
            this.log('Session ID: ' + this.sessionId);
            
            // P1.1 FIX: Setup SPA navigation listeners IMMEDIATELY (before any async ops)
            // This ensures we catch pushState/popstate even if they fire during init
            this.setupSPANavigation();
            
            // P1.1 FIX: Attach SPA observer IMMEDIATELY before any other init
            // This catches SPA mount even if it happens during our init sequence
            this.attachEarlySPAObserver();
            
            // Fetch visitor location, then initialize tracking
            var self = this;
            this.fetchVisitorLocation(function() {
                // Location fetched (or failed), now start tracking
                self.trackPageView();
                self.setupTriggers();
                self.setupDemandTracking();
                
                // Phase 2C: Initialize unlock feature triggers
                self.initUnlockTriggers();
                
                self.initialized = true;
                self.log('=== Initialization Complete ===');
            });
        },
        
        // P1.1 FIX: Early SPA observer - attaches BEFORE init completes
        earlySPAObserver: null,
        earlySPAObserverTriggered: false,
        
        attachEarlySPAObserver: function() {
            var self = this;
            
            if (!('MutationObserver' in window)) {
                self.log('[EARLY-OBS] MutationObserver not supported');
                return;
            }
            
            // Determine observation target: #root (SPA container) or body
            var observeTarget = document.getElementById('root') || document.body;
            var targetName = observeTarget.id ? '#' + observeTarget.id : 'body';
            
            self.log('[EARLY-OBS] Attaching early observer to ' + targetName);
            
            var debounceTimer = null;
            
            self.earlySPAObserver = new MutationObserver(function(mutations) {
                // Check if substantial content was added
                var hasNewContent = false;
                var addedNodeCount = 0;
                
                for (var i = 0; i < mutations.length; i++) {
                    var mutation = mutations[i];
                    if (mutation.addedNodes.length > 0) {
                        for (var j = 0; j < mutation.addedNodes.length; j++) {
                            var node = mutation.addedNodes[j];
                            if (node.nodeType === 1 && !node.classList.contains('vd-auto-injected')) {
                                addedNodeCount++;
                                // Check if it looks like vehicle content
                                if (node.querySelector && (
                                    node.querySelector('[data-vd-vin], [data-vin], .vehicle-card, .inventory-item') ||
                                    node.matches && node.matches('[data-vd-vin], [data-vin], .vehicle-card, .inventory-item')
                                )) {
                                    hasNewContent = true;
                                }
                            }
                        }
                    }
                }
                
                // Also check if #root now has substantial children (SPA mounted)
                if (!hasNewContent && observeTarget.id === 'root') {
                    var rootChildren = observeTarget.children.length;
                    if (rootChildren > 1) {
                        hasNewContent = true;
                    }
                }
                
                if (hasNewContent || addedNodeCount > 5) {
                    clearTimeout(debounceTimer);
                    debounceTimer = setTimeout(function() {
                        self.log('[EARLY-OBS] SPA content detected (' + addedNodeCount + ' nodes added)');
                        self.earlySPAObserverTriggered = true;
                        
                        // Trigger scan if auto-injection is enabled and not already successful
                        if (self.autoInjection && self.autoInjection.enabled && 
                            !self.autoInjection.firstSuccessfulMount) {
                            
                            var cardsFound = self.countVehicleCards ? self.countVehicleCards() : 0;
                            self.log('[EARLY-OBS] Cards in DOM: ' + cardsFound);
                            
                            if (cardsFound > 0) {
                                self.log('[EARLY-OBS] Triggering scan');
                                var result = self.runAutoInjectionScan();
                                if (result && result.injected > 0) {
                                    self.autoInjection.firstSuccessfulMount = true;
                                    self.log('[EARLY-OBS] SUCCESS - CTAs mounted via early observer');
                                }
                            }
                        }
                    }, 200);
                }
            });
            
            self.earlySPAObserver.observe(observeTarget, {
                childList: true,
                subtree: true
            });
            
            self.log('[EARLY-OBS] Observer attached, watching for SPA mount');
        },
        
        // P1 Hardening: SPA Navigation Support
        setupSPANavigation: function() {
            if (this.navigationListenersAttached) {
                this.log('[SPA] Navigation listeners already attached');
                return;
            }
            
            var self = this;
            this.lastUrl = window.location.href;
            
            // Handle browser back/forward
            window.addEventListener('popstate', function(e) {
                self.handleNavigation('popstate');
            });
            
            // Handle hash changes (for hash-based routing)
            window.addEventListener('hashchange', function(e) {
                self.handleNavigation('hashchange');
            });
            
            // Intercept pushState and replaceState for SPA frameworks
            var originalPushState = history.pushState;
            var originalReplaceState = history.replaceState;
            
            history.pushState = function() {
                originalPushState.apply(history, arguments);
                self.handleNavigation('pushState');
            };
            
            history.replaceState = function() {
                originalReplaceState.apply(history, arguments);
                self.handleNavigation('replaceState');
            };
            
            this.navigationListenersAttached = true;
            this.log('[SPA] Navigation listeners attached');
        },
        
        handleNavigation: function(source) {
            var newUrl = window.location.href;
            var oldUrl = this.lastUrl;
            
            // Only process if URL actually changed
            if (newUrl === oldUrl) {
                this.log('[NAV] URL unchanged (' + source + '), skipping');
                return;
            }
            
            // P1.1 FIX: Detailed navigation logging
            this.log('[NAV] ========================================');
            this.log('[NAV] Route change detected via ' + source);
            this.log('[NAV] ' + oldUrl + ' -> ' + newUrl);
            this.log('[NAV] ========================================');
            
            this.lastUrl = newUrl;
            
            var self = this;
            
            // P2.0 FIX: If settings not loaded yet, fetch them first then proceed
            if (!this.autoInjection.settings) {
                this.log('[NAV] Settings not loaded yet, fetching before scan...');
                this.fetchUnlockSettings(function(settings) {
                    if (settings) {
                        self.autoInjection.settings = settings;
                        self.autoInjection.initialized = true;
                        self.log('[NAV] Settings loaded: enabled=' + settings.enabled + ', mode=' + settings.injection_mode);
                    }
                    self.proceedWithNavigation(newUrl, oldUrl);
                });
                return;
            }
            
            this.proceedWithNavigation(newUrl, oldUrl);
        },
        
        proceedWithNavigation: function(newUrl, oldUrl) {
            var self = this;
            
            // P1.1 FIX: Re-enable auto-injection on navigation (in case we're now on inventory)
            // This handles the case where script loaded on home page with no cars
            if (this.autoInjection.settings && 
                this.autoInjection.settings.enabled && 
                this.autoInjection.settings.injection_mode === 'auto') {
                this.autoInjection.enabled = true;
                this.log('[NAV] Auto-injection enabled for new route');
            }
            
            // P1.1 FIX: Reset bootstrap state for new navigation
            this.autoInjection.firstSuccessfulMount = false;
            this.autoInjection.bootstrapComplete = false;
            this.autoInjection.bootstrapStartTime = Date.now();
            this.autoInjection.attemptCount = 0;
            
            // P1.1 FIX: Start waitForCardsAndScan with full retry logic
            this.log('[NAV] Starting waitForCardsAndScan...');
            this.waitForCardsAndScan(function() {
                // Track the page view (non-blocking)
                self.trackAsync('pageview', {
                    url: newUrl,
                    referrer: oldUrl,
                    spa_navigation: true
                });
            });
        },
        
        // P1.1 FIX: Wait for vehicle cards AND successful CTA mount
        waitForCardsAndScan: function(callback) {
            var self = this;
            var startTime = Date.now();
            var maxWait = 10000;  // 10 second max
            var checkInterval = 300;  // Check every 300ms
            var minDebounce = 500;  // 500ms initial debounce for SPA
            var attemptNum = 0;
            
            this.log('[NAV] waitForCardsAndScan started (maxWait: ' + maxWait + 'ms)');
            this.log('[NAV] autoInjection.enabled: ' + this.autoInjection.enabled);
            this.log('[NAV] autoInjection.settings: ' + (this.autoInjection.settings ? 'present' : 'null'));
            
            // Initial debounce to let route change complete
            setTimeout(function() {
                self.log('[NAV] Initial debounce complete, starting scan loop');
                checkAndScan();
            }, minDebounce);
            
            function checkAndScan() {
                attemptNum++;
                var elapsed = Date.now() - startTime;
                var cardsFound = self.countVehicleCards ? self.countVehicleCards() : 0;
                var ctasMounted = self.autoInjection.stats ? self.autoInjection.stats.injected : 0;
                
                // P2.0 FIX: Re-check settings on each attempt (in case they loaded async)
                if (self.autoInjection.settings && 
                    self.autoInjection.settings.enabled && 
                    self.autoInjection.settings.injection_mode === 'auto' &&
                    !self.autoInjection.enabled) {
                    self.autoInjection.enabled = true;
                    self.log('[NAV] Auto-injection enabled (settings now available)');
                }
                
                self.log('[NAV] Attempt #' + attemptNum + ' @ ' + elapsed + 'ms | cards: ' + cardsFound + ' | CTAs: ' + ctasMounted + ' | enabled: ' + self.autoInjection.enabled);
                
                // SUCCESS: CTA mounted
                if (self.autoInjection.firstSuccessfulMount) {
                    self.log('[NAV] SUCCESS - CTAs already mounted');
                    if (callback) callback();
                    return;
                }
                
                // Try to scan if cards exist AND auto-injection is enabled
                if (cardsFound > 0 && self.autoInjection.enabled) {
                    self.log('[NAV] Cards found and enabled, running scan...');
                    
                    // Re-detect page type for new route
                    self.autoInjection.pageType = self.detectPageTypeAdvanced();
                    self.log('[NAV] Page type: ' + self.autoInjection.pageType);
                    
                    var result = self.runAutoInjectionScan();
                    var mounted = result ? result.injected : 0;
                    
                    self.log('[NAV] Scan result: ' + mounted + ' CTAs mounted');
                    
                    if (mounted > 0) {
                        self.autoInjection.firstSuccessfulMount = true;
                        self.log('[NAV] SUCCESS - First CTA mounted after ' + elapsed + 'ms');
                        if (callback) callback();
                        return;
                    }
                } else if (cardsFound > 0 && !self.autoInjection.enabled) {
                    self.log('[NAV] Cards found but auto-injection disabled (settings: ' + (self.autoInjection.settings ? 'present' : 'null') + ')');
                }
                
                // TIMEOUT
                if (elapsed >= maxWait) {
                    self.log('[NAV] TIMEOUT after ' + elapsed + 'ms - relying on MutationObserver');
                    if (callback) callback();
                    return;
                }
                
                // Continue polling
                setTimeout(checkAndScan, checkInterval);
            }
        },
        
        // Visitor location tracking using free IP geolocation
        visitorLocation: null,
        
        fetchVisitorLocation: function(callback) {
            var self = this;
            
            // Check if we have cached location
            try {
                var cached = sessionStorage.getItem('vd_visitor_location');
                if (cached) {
                    self.visitorLocation = JSON.parse(cached);
                    self.log('Using cached visitor location: ' + self.visitorLocation.zip);
                    if (callback) callback();
                    return;
                }
            } catch (e) {}
            
            // Fetch from free IP geolocation API
            // Using ipapi.co which supports HTTPS on free tier
            fetch('https://ipapi.co/json/')
                .then(function(response) { return response.json(); })
                .then(function(data) {
                    if (data && data.postal && !data.error) {
                        self.visitorLocation = {
                            zip: data.postal,
                            city: data.city,
                            state: data.region,
                            lat: data.latitude,
                            lng: data.longitude
                        };
                        self.log('Visitor location detected: ' + data.postal + ' (' + data.city + ', ' + data.region + ')');
                        
                        // Cache for session
                        try {
                            sessionStorage.setItem('vd_visitor_location', JSON.stringify(self.visitorLocation));
                        } catch (e) {}
                    } else {
                        self.log('Could not determine visitor location: ' + (data.reason || 'unknown'));
                    }
                    if (callback) callback();
                })
                .catch(function(err) {
                    self.log('Location fetch failed: ' + err.message);
                    if (callback) callback();
                });
        },
        
        getVisitorZip: function() {
            return this.visitorLocation ? this.visitorLocation.zip : null;
        },
        
        getVisitorCoords: function() {
            if (this.visitorLocation && this.visitorLocation.lat) {
                return { lat: this.visitorLocation.lat, lng: this.visitorLocation.lng };
            }
            return null;
        },
        
        getOrCreateVisitorId: function() {
            var vid;
            try {
                vid = localStorage.getItem('vd_visitor_id');
                if (!vid) {
                    vid = 'vd_v_' + Math.random().toString(36).substr(2, 9) + '_' + Date.now().toString(36);
                    localStorage.setItem('vd_visitor_id', vid);
                    this.log('Created new visitor ID');
                } else {
                    this.log('Using existing visitor ID');
                }
            } catch (e) {
                vid = 'vd_v_' + Math.random().toString(36).substr(2, 9) + '_' + Date.now().toString(36);
                this.log('localStorage blocked, using temp visitor ID');
            }
            return vid;
        },
        
        getOrCreateSessionId: function() {
            var sid;
            try {
                sid = sessionStorage.getItem('vd_session_id');
                if (!sid) {
                    sid = 'vd_s_' + Math.random().toString(36).substr(2, 9);
                    sessionStorage.setItem('vd_session_id', sid);
                    this.log('Created new session ID');
                } else {
                    this.log('Using existing session ID');
                }
            } catch (e) {
                sid = 'vd_s_' + Math.random().toString(36).substr(2, 9);
                this.log('SessionStorage blocked, using temp session ID');
            }
            return sid;
        },
        
        getUTMParams: function() {
            try {
                var params = new URLSearchParams(window.location.search);
                return {
                    utm_source: params.get('utm_source'),
                    utm_medium: params.get('utm_medium'),
                    utm_campaign: params.get('utm_campaign')
                };
            } catch (e) {
                return { utm_source: null, utm_medium: null, utm_campaign: null };
            }
        },
        
        track: function(eventType, data) {
            var self = this;
            var utm = this.getUTMParams();
            
            this.log('Tracking event: ' + eventType, data);
            
            // P1 Hardening: Non-blocking analytics with timeout
            var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
            var timeoutId = null;
            var timeout = 3000;  // 3 second timeout
            
            if (controller) {
                timeoutId = setTimeout(function() {
                    controller.abort();
                    self.log('[Analytics] Track request timed out: ' + eventType);
                }, timeout);
            }
            
            var fetchOptions = {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    public_key: this.config.publicKey,
                    session_id: this.sessionId,
                    event_type: eventType,
                    page_url: window.location.pathname,
                    referrer: document.referrer,
                    utm_source: utm.utm_source,
                    utm_medium: utm.utm_medium,
                    utm_campaign: utm.utm_campaign,
                    device_type: data ? data.device_type : null,
                    browser: data ? data.browser : null
                })
            };
            
            if (controller) {
                fetchOptions.signal = controller.signal;
            }
            
            fetch(this.config.apiUrl + '/api/public/track', fetchOptions)
                .then(function(r) { 
                    if (timeoutId) clearTimeout(timeoutId);
                    return r.json(); 
                })
                .then(function(d) {
                    if (d.visitor_id) self.visitorId = d.visitor_id;
                    self.log('Track API success: ' + eventType, d);
                })
                .catch(function(err) {
                    if (timeoutId) clearTimeout(timeoutId);
                    // P1: Silently ignore analytics errors - never break the page
                    if (err.name !== 'AbortError') {
                        self.log('Track API failed (non-blocking): ' + eventType);
                    }
                });
        },
        
        trackPageView: function() {
            var isMobile = /Mobile|Android|iPhone/i.test(navigator.userAgent);
            var browser = 'Other';
            if (navigator.userAgent.indexOf('Chrome') > -1) browser = 'Chrome';
            else if (navigator.userAgent.indexOf('Firefox') > -1) browser = 'Firefox';
            else if (navigator.userAgent.indexOf('Safari') > -1) browser = 'Safari';
            
            this.log('Page view detected', { device: isMobile ? 'mobile' : 'desktop', browser: browser });
            
            this.track('pageview', {
                device_type: isMobile ? 'mobile' : 'desktop',
                browser: browser
            });
        },
        
        // ============== Demand Event Engine ==============
        
        setupDemandTracking: function() {
            var self = this;
            this.log('=== Setting up Demand Event Tracking ===');
            
            // Setup viewport observer for vehicle cards
            this.setupViewportObserver();
            
            // Setup time tracking for vehicles
            this.setupTimeTracking();
            
            // Setup unlock attempt tracking
            this.setupUnlockTracking();
            
            // Setup periodic flush of queued events
            this.demandFlushTimer = setInterval(function() {
                self.flushDemandEvents();
            }, 5000); // Flush every 5 seconds
            
            // Flush on page unload
            window.addEventListener('beforeunload', function() {
                self.flushDemandEvents(true);
            });
            
            this.log('Demand tracking setup complete');
        },
        
        setupViewportObserver: function() {
            var self = this;
            
            if (!('IntersectionObserver' in window)) {
                this.log('IntersectionObserver not supported, skipping viewport tracking');
                return;
            }
            
            this.viewportObserver = new IntersectionObserver(function(entries) {
                entries.forEach(function(entry) {
                    if (entry.isIntersecting) {
                        var vehicle = self.extractVehicleData(entry.target);
                        if (vehicle && vehicle.vehicle_id) {
                            self.trackVehicleView(vehicle);
                        }
                    }
                });
            }, {
                threshold: 0.5,  // 50% visible
                rootMargin: '0px'
            });
            
            // Observe existing vehicle cards
            this.observeVehicleCards();
            
            // Setup MutationObserver to watch for dynamically added vehicle cards
            if ('MutationObserver' in window) {
                var mutationObserver = new MutationObserver(function(mutations) {
                    mutations.forEach(function(mutation) {
                        mutation.addedNodes.forEach(function(node) {
                            if (node.nodeType === 1) {
                                self.observeVehicleCards(node);
                            }
                        });
                    });
                });
                mutationObserver.observe(document.body, { childList: true, subtree: true });
            }
        },
        
        observeVehicleCards: function(container) {
            var self = this;
            var root = container || document;
            
            // Look for elements with data-vd-vehicle attribute
            var vehicleCards = root.querySelectorAll ? root.querySelectorAll('[data-vd-vehicle]') : [];
            vehicleCards.forEach(function(card) {
                if (!card._vdObserved && self.viewportObserver) {
                    self.viewportObserver.observe(card);
                    card._vdObserved = true;
                }
            });
            
            if (vehicleCards.length > 0) {
                this.log('Observing ' + vehicleCards.length + ' vehicle cards for viewport visibility');
            }
        },
        
        extractVehicleData: function(element) {
            if (!element || !element.dataset) return null;
            
            var data = element.dataset;
            return {
                vehicle_id: data.vdVehicle || data.vdVehicleId || null,
                year: data.vdYear ? parseInt(data.vdYear, 10) : null,
                make: data.vdMake || null,
                model: data.vdModel || null,
                trim: data.vdTrim || null,
                price: data.vdPrice ? parseFloat(data.vdPrice) : null,
                body_type: data.vdBodyType || null
            };
        },
        
        trackVehicleView: function(vehicle) {
            var vehicleId = vehicle.vehicle_id;
            if (!vehicleId) return;
            
            // Increment view count
            if (!this.vehicleViewCounts[vehicleId]) {
                this.vehicleViewCounts[vehicleId] = 0;
            }
            this.vehicleViewCounts[vehicleId]++;
            
            var viewCount = this.vehicleViewCounts[vehicleId];
            var eventType = viewCount > 1 ? 'vehicle_repeat_view' : 'vehicle_view';
            
            this.log('Vehicle ' + eventType + ': ' + vehicleId + ' (view #' + viewCount + ')');
            
            this.queueDemandEvent({
                event_type: eventType,
                vehicle: vehicle,
                view_count: viewCount
            });
            
            // Check for price band interest (multiple vehicles in same price range)
            this.checkPriceBandInterest(vehicle);
            
            // Start time tracking for this vehicle
            this.startVehicleTimeTracking(vehicleId);
        },
        
        checkPriceBandInterest: function(vehicle) {
            if (!vehicle.price) return;
            
            var priceBand = this.calculatePriceBand(vehicle.price);
            if (!this.priceBandViews) this.priceBandViews = {};
            if (!this.priceBandViews[priceBand]) this.priceBandViews[priceBand] = new Set();
            
            this.priceBandViews[priceBand].add(vehicle.vehicle_id);
            
            // If 3+ vehicles viewed in same price band, track interest
            if (this.priceBandViews[priceBand].size >= 3) {
                this.log('Price band interest detected: ' + priceBand);
                this.queueDemandEvent({
                    event_type: 'price_band_interest',
                    vehicle: { price: vehicle.price },
                    metadata: { 
                        price_band: priceBand,
                        vehicles_viewed: this.priceBandViews[priceBand].size
                    }
                });
            }
        },
        
        calculatePriceBand: function(price) {
            if (price < 10000) return 'under-10k';
            if (price < 20000) return '10k-20k';
            if (price < 30000) return '20k-30k';
            if (price < 40000) return '30k-40k';
            if (price < 50000) return '40k-50k';
            if (price < 75000) return '50k-75k';
            if (price < 100000) return '75k-100k';
            return '100k-plus';
        },
        
        setupTimeTracking: function() {
            var self = this;
            
            // Track time spent when page visibility changes
            document.addEventListener('visibilitychange', function() {
                if (document.hidden) {
                    self.pauseAllTimeTracking();
                } else {
                    self.resumeAllTimeTracking();
                }
            });
        },
        
        startVehicleTimeTracking: function(vehicleId) {
            if (!this.vehicleViewTimes[vehicleId]) {
                this.vehicleViewTimes[vehicleId] = {
                    startTime: Date.now(),
                    totalTime: 0,
                    isPaused: false
                };
            } else if (this.vehicleViewTimes[vehicleId].isPaused) {
                this.vehicleViewTimes[vehicleId].startTime = Date.now();
                this.vehicleViewTimes[vehicleId].isPaused = false;
            }
        },
        
        pauseAllTimeTracking: function() {
            var now = Date.now();
            for (var vehicleId in this.vehicleViewTimes) {
                var tracking = this.vehicleViewTimes[vehicleId];
                if (!tracking.isPaused) {
                    tracking.totalTime += (now - tracking.startTime);
                    tracking.isPaused = true;
                }
            }
        },
        
        resumeAllTimeTracking: function() {
            var now = Date.now();
            for (var vehicleId in this.vehicleViewTimes) {
                var tracking = this.vehicleViewTimes[vehicleId];
                if (tracking.isPaused) {
                    tracking.startTime = now;
                    tracking.isPaused = false;
                }
            }
        },
        
        getVehicleTimeSpent: function(vehicleId) {
            var tracking = this.vehicleViewTimes[vehicleId];
            if (!tracking) return 0;
            
            var total = tracking.totalTime;
            if (!tracking.isPaused) {
                total += (Date.now() - tracking.startTime);
            }
            return Math.round(total / 1000); // Return seconds
        },
        
        setupUnlockTracking: function() {
            var self = this;
            
            // Listen for clicks on unlock elements
            document.addEventListener('click', function(e) {
                var target = e.target;
                
                // Walk up DOM to find unlock trigger
                while (target && target !== document) {
                    if (target.hasAttribute && target.hasAttribute('data-vd-unlock')) {
                        var vehicle = self.extractVehicleData(target) || self.findParentVehicleData(target);
                        self.trackUnlockAttempt(vehicle, target.dataset.vdUnlock);
                        break;
                    }
                    target = target.parentNode;
                }
            }, true);
        },
        
        findParentVehicleData: function(element) {
            var current = element.parentNode;
            while (current && current !== document) {
                if (current.hasAttribute && current.hasAttribute('data-vd-vehicle')) {
                    return this.extractVehicleData(current);
                }
                current = current.parentNode;
            }
            return null;
        },
        
        trackUnlockAttempt: function(vehicle, unlockType) {
            var vehicleId = vehicle ? vehicle.vehicle_id : null;
            
            this.log('Unlock attempt: ' + (unlockType || 'generic') + ' for vehicle ' + (vehicleId || 'unknown'));
            
            // Track this attempt
            this.sessionUnlockAttempts.push({
                vehicle_id: vehicleId,
                unlock_type: unlockType,
                timestamp: Date.now()
            });
            
            // Record unlock attempt event
            this.queueDemandEvent({
                event_type: 'unlock_attempt',
                vehicle: vehicle,
                metadata: { unlock_type: unlockType }
            });
            
            // Check for multiple unlock attempts in session
            if (this.sessionUnlockAttempts.length >= 2) {
                this.queueDemandEvent({
                    event_type: 'multi_unlock_session',
                    metadata: { total_attempts: this.sessionUnlockAttempts.length }
                });
            }
            
            // Check for unlocks across different vehicles
            var uniqueVehicles = new Set(this.sessionUnlockAttempts.map(function(a) { return a.vehicle_id; }).filter(Boolean));
            if (uniqueVehicles.size >= 2) {
                this.queueDemandEvent({
                    event_type: 'cross_vehicle_unlock',
                    metadata: { unique_vehicles: uniqueVehicles.size }
                });
            }
        },
        
        queueDemandEvent: function(eventData) {
            var utm = this.getUTMParams();
            var coords = this.getVisitorCoords();
            
            var event = {
                event_type: eventData.event_type,
                vehicle: eventData.vehicle || null,
                time_spent_seconds: eventData.time_spent_seconds || null,
                view_count: eventData.view_count || null,
                page_type: this.detectPageType(),
                page_url: window.location.href,
                referrer: document.referrer,
                utm_source: utm.utm_source,
                utm_medium: utm.utm_medium,
                utm_campaign: utm.utm_campaign,
                visitor_zip: this.getVisitorZip(),
                visitor_lat: coords ? coords.lat : null,
                visitor_lng: coords ? coords.lng : null,
                metadata: eventData.metadata || null,
                queued_at: Date.now()
            };
            
            this.demandEventQueue.push(event);
            this.log('Queued demand event: ' + eventData.event_type, event);
            
            // Flush immediately if queue gets large
            if (this.demandEventQueue.length >= 10) {
                this.flushDemandEvents();
            }
        },
        
        detectPageType: function() {
            var path = window.location.pathname.toLowerCase();
            var url = window.location.href.toLowerCase();
            
            // Common automotive page patterns
            if (path.match(/\/vehicle\/|\/(new|used)-\d{4}-|\/(inventory|listing)\/[a-z0-9]/i)) {
                return 'VDP'; // Vehicle Detail Page
            }
            if (path.match(/\/(inventory|search|listings|new-cars|used-cars|vehicles)/i)) {
                return 'SRP'; // Search Results Page
            }
            if (path === '/' || path === '/index.html' || path.match(/\/home/i)) {
                return 'homepage';
            }
            return 'other';
        },
        
        flushDemandEvents: function(sync) {
            if (this.demandEventQueue.length === 0) return;
            
            var self = this;
            var events = this.demandEventQueue.slice();
            this.demandEventQueue = [];
            
            // Add final time-spent data for viewed vehicles
            events = events.map(function(e) {
                if (e.vehicle && e.vehicle.vehicle_id && !e.time_spent_seconds) {
                    e.time_spent_seconds = self.getVehicleTimeSpent(e.vehicle.vehicle_id);
                }
                return e;
            });
            
            this.log('Flushing ' + events.length + ' demand events');
            
            var payload = {
                public_key: this.config.publicKey,
                visitor_id: this.visitorId,
                session_id: this.sessionId,
                events: events
            };
            
            if (sync && navigator.sendBeacon) {
                // Use sendBeacon for reliable delivery on page unload
                navigator.sendBeacon(
                    this.config.apiUrl + '/api/public/demand/events/batch',
                    JSON.stringify(payload)
                );
                this.log('Sent demand events via sendBeacon');
            } else {
                // P1 Hardening: Non-blocking with timeout
                var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
                var timeoutId = null;
                var timeout = 5000;  // 5 second timeout for batch
                
                if (controller) {
                    timeoutId = setTimeout(function() {
                        controller.abort();
                        self.log('[Analytics] Demand batch timed out');
                        // Re-queue on timeout
                        self.demandEventQueue = events.concat(self.demandEventQueue);
                    }, timeout);
                }
                
                var fetchOptions = {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                };
                
                if (controller) {
                    fetchOptions.signal = controller.signal;
                }
                
                fetch(this.config.apiUrl + '/api/public/demand/events/batch', fetchOptions)
                    .then(function(r) { 
                        if (timeoutId) clearTimeout(timeoutId);
                        return r.json(); 
                    })
                    .then(function(d) {
                        self.log('Demand events batch response', d);
                    })
                    .catch(function(err) {
                        if (timeoutId) clearTimeout(timeoutId);
                        if (err.name !== 'AbortError') {
                            self.log('Demand events batch failed (non-blocking)');
                            // Re-queue failed events
                            self.demandEventQueue = events.concat(self.demandEventQueue);
                        }
                    });
            }
        },
        
        // ============== End Demand Event Engine ==============
        
        setupTriggers: function() {
            var self = this;
            
            // Count existing triggers on page load
            var existingTriggers = document.querySelectorAll('[data-vd-trigger]');
            this.triggersFound = existingTriggers.length;
            this.log('Triggers found on page load: ' + this.triggersFound);
            
            if (this.triggersFound === 0) {
                this.log('No [data-vd-trigger] elements found. Add data-vd-trigger attribute to elements that should open the offer modal.');
            }
            
            // Use event delegation on document for better reliability with dynamic content
            // This ensures triggers added after page load (e.g., by React, Vue, etc.) still work
            document.addEventListener('click', function(e) {
                var target = e.target;
                var triggerElement = null;
                
                // Walk up the DOM tree to find the closest trigger element
                while (target && target !== document) {
                    if (target.hasAttribute && target.hasAttribute('data-vd-trigger')) {
                        triggerElement = target;
                        break;
                    }
                    target = target.parentNode;
                }
                
                if (triggerElement) {
                    e.preventDefault();
                    e.stopPropagation();
                    self.log('Trigger clicked', { element: triggerElement.tagName, text: triggerElement.textContent.substring(0, 50) });
                    self.openModal();
                }
            }, true); // Use capture phase for better reliability
            
            // Also set up a MutationObserver to log when new triggers are added (debug mode only)
            if (this.debug && typeof MutationObserver !== 'undefined') {
                var observer = new MutationObserver(function(mutations) {
                    mutations.forEach(function(mutation) {
                        mutation.addedNodes.forEach(function(node) {
                            if (node.nodeType === 1) { // Element node
                                if (node.hasAttribute && node.hasAttribute('data-vd-trigger')) {
                                    self.triggersFound++;
                                    self.log('New trigger element added to DOM', { element: node.tagName });
                                }
                                // Also check children
                                var childTriggers = node.querySelectorAll ? node.querySelectorAll('[data-vd-trigger]') : [];
                                if (childTriggers.length > 0) {
                                    self.triggersFound += childTriggers.length;
                                    self.log('New trigger elements added to DOM: ' + childTriggers.length);
                                }
                            }
                        });
                    });
                });
                observer.observe(document.body, { childList: true, subtree: true });
                this.log('MutationObserver active - will log dynamically added triggers');
            }
            
            this.log('Event delegation setup complete - clicks on [data-vd-trigger] elements will open modal');
        },
        
        openModal: function() {
            if (document.getElementById('vd-modal')) {
                this.log('Modal already open, ignoring');
                return;
            }
            
            this.log('Opening modal');
            var self = this;
            var modal = document.createElement('div');
            modal.id = 'vd-modal';
            modal.innerHTML = '<div style="position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center;z-index:10000;"><div style="background:white;padding:30px;border-radius:12px;max-width:400px;width:90%;box-shadow:0 20px 60px rgba(0,0,0,0.3);position:relative;"><h2 style="margin:0 0 10px;font-size:24px;">Claim Your Offer</h2><p style="color:#666;margin-bottom:8px;">Enter your name and phone number to receive a verification code.</p><p style="color:#999;font-size:12px;margin-bottom:20px;">Email is optional and used for follow-up only.</p><div id="vd-form"><input type="text" id="vd-name" placeholder="Full Name *" style="width:100%;padding:12px;border:1px solid #ddd;border-radius:6px;margin-bottom:10px;box-sizing:border-box;" required><input type="tel" id="vd-phone" placeholder="Phone Number * (e.g. +1 555 123 4567)" style="width:100%;padding:12px;border:1px solid #ddd;border-radius:6px;margin-bottom:10px;box-sizing:border-box;" required><input type="email" id="vd-email" placeholder="Email (optional)" style="width:100%;padding:12px;border:1px solid #ddd;border-radius:6px;margin-bottom:15px;box-sizing:border-box;"><button id="vd-submit" style="width:100%;padding:12px;background:linear-gradient(135deg,#667eea,#764ba2);color:white;border:none;border-radius:6px;cursor:pointer;font-size:16px;">Get Access</button></div><div id="vd-verify" style="display:none;"><p style="color:#666;margin-bottom:15px;text-align:center;">Enter the 6-digit code sent to your phone</p><input type="text" id="vd-code" placeholder="Enter 6-digit code" style="width:100%;padding:12px;border:1px solid #ddd;border-radius:6px;margin-bottom:15px;box-sizing:border-box;text-align:center;font-size:20px;letter-spacing:5px;" maxlength="6"><button id="vd-verify-btn" style="width:100%;padding:12px;background:linear-gradient(135deg,#667eea,#764ba2);color:white;border:none;border-radius:6px;cursor:pointer;font-size:16px;">Verify</button></div><div id="vd-success" style="display:none;text-align:center;"><div style="font-size:48px;margin-bottom:10px;">&#127881;</div><h3 style="margin:0 0 10px;">You are In!</h3><p id="vd-discount-code" style="background:#f0f0f0;padding:15px;border-radius:6px;font-family:monospace;font-size:18px;"></p></div><button id="vd-close" style="position:absolute;top:10px;right:15px;background:none;border:none;font-size:24px;cursor:pointer;color:#999;">x</button><p id="vd-error" style="color:red;margin-top:10px;display:none;"></p></div></div>';
            document.body.appendChild(modal);
            
            document.getElementById('vd-close').onclick = function() { 
                self.log('Modal closed by user');
                modal.parentNode.removeChild(modal); 
            };
            document.getElementById('vd-submit').onclick = function() { 
                self.submitLead(); 
            };
            document.getElementById('vd-verify-btn').onclick = function() { 
                self.verifyCode(); 
            };
            
            this.log('Modal opened successfully');
        },
        
        normalizePhone: function(phone) {
            // Remove all non-digit characters except leading +
            var cleaned = phone.replace(/[^\d+]/g, '');
            // If no + prefix, assume US and add +1
            if (!cleaned.startsWith('+')) {
                // Remove leading 1 if present (US country code without +)
                if (cleaned.startsWith('1') && cleaned.length === 11) {
                    cleaned = '+' + cleaned;
                } else if (cleaned.length === 10) {
                    cleaned = '+1' + cleaned;
                } else {
                    cleaned = '+' + cleaned;
                }
            }
            return cleaned;
        },
        
        showError: function(message) {
            var errorEl = document.getElementById('vd-error');
            if (errorEl) {
                errorEl.textContent = message;
                errorEl.style.display = 'block';
            }
            this.log('Error displayed: ' + message);
        },
        
        hideError: function() {
            var errorEl = document.getElementById('vd-error');
            if (errorEl) {
                errorEl.style.display = 'none';
            }
        },
        
        submitLead: function() {
            var self = this;
            var name = document.getElementById('vd-name').value;
            var phoneRaw = document.getElementById('vd-phone').value;
            var email = document.getElementById('vd-email').value || null;
            
            this.hideError();
            
            // Name is required
            if (!name || name.trim() === '') {
                this.showError('Please enter your full name');
                this.log('Submit failed: no name');
                return;
            }
            
            // Phone is required
            if (!phoneRaw || phoneRaw.trim() === '') {
                this.showError('Please enter your phone number');
                this.log('Submit failed: no phone');
                return;
            }
            
            // Normalize phone to E.164 format
            var phone = this.normalizePhone(phoneRaw);
            this.log('Submitting lead', { name: name, phone: phone, email: email });
            
            // Store for later use
            this.leadName = name;
            this.leadPhone = phone;
            this.leadEmail = email;
            
            var utm = this.getUTMParams();
            
            // Flush any pending demand events before lead capture
            this.flushDemandEvents();
            
            this.log('Calling lead capture API...');
            fetch(this.config.apiUrl + '/api/public/leads/capture', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    public_key: this.config.publicKey,
                    offer_id: this.config.offerId,
                    name: name,
                    phone: phone,
                    email: email,
                    visitor_id: this.visitorId,
                    session_id: this.sessionId,
                    utm_source: utm.utm_source,
                    utm_medium: utm.utm_medium,
                    utm_campaign: utm.utm_campaign
                })
            }).then(function(r) { 
                self.log('Lead capture response status: ' + r.status);
                return r.json(); 
            }).then(function(d) {
                self.log('Lead capture API response', d);
                if (d.success) {
                    if (d.events_linked) {
                        self.log('Linked ' + d.events_linked + ' demand events to lead');
                    }
                    self.log('Lead captured successfully, now sending OTP...');
                    self.sendOTP(phone, email);
                } else {
                    var errorMsg = d.detail || 'Error capturing lead. Please try again.';
                    self.showError(errorMsg);
                    self.log('Lead capture API failed', d);
                }
            }).catch(function(e) {
                self.log('Lead capture API error', e);
                self.showError('Error submitting. Please try again.');
            });
        },
        
        sendOTP: function(phone, email) {
            var self = this;
            this.log('=== SENDING OTP REQUEST ===');
            this.log('Phone: ' + phone);
            this.log('Email: ' + (email || 'not provided'));
            this.log('API URL: ' + this.config.apiUrl + '/api/public/verify/send-otp');
            
            fetch(this.config.apiUrl + '/api/public/verify/send-otp', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    public_key: this.config.publicKey,
                    phone: phone,
                    email: email
                })
            }).then(function(r) { 
                self.log('OTP API response status: ' + r.status);
                return r.json(); 
            }).then(function(d) {
                self.log('OTP API response body:', d);
                if (d.success) {
                    document.getElementById('vd-form').style.display = 'none';
                    document.getElementById('vd-verify').style.display = 'block';
                    self.hideError();
                    
                    if (d.sms_sent) {
                        self.log('SMS sent successfully!');
                    } else if (d.mock_mode) {
                        self.log('MOCK MODE: Use code "123456" or check server logs for actual code');
                    } else {
                        self.log('OTP generated but SMS may not have been sent. Check response: ' + JSON.stringify(d));
                    }
                } else {
                    var errorMsg = d.detail || 'Error sending verification code. Please try again.';
                    self.showError(errorMsg);
                    self.log('OTP send failed: ' + errorMsg, d);
                }
            }).catch(function(e) {
                self.log('OTP API error:', e);
                self.showError('Error sending verification code. Please check your phone number and try again.');
            });
        },
        
        verifyCode: function() {
            var self = this;
            var code = document.getElementById('vd-code').value;
            
            this.hideError();
            this.log('Verifying OTP code', { phone: this.leadPhone, code: code });
            
            if (!code || code.trim() === '') {
                this.showError('Please enter the verification code');
                return;
            }
            
            fetch(this.config.apiUrl + '/api/public/verify/confirm-otp', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    public_key: this.config.publicKey,
                    phone: this.leadPhone,
                    email: this.leadEmail,
                    code: code,
                    offer_id: this.config.offerId
                })
            }).then(function(r) { return r.json(); }).then(function(d) {
                self.log('Verify OTP API response', d);
                if (d.verified) {
                    document.getElementById('vd-verify').style.display = 'none';
                    document.getElementById('vd-success').style.display = 'block';
                    document.getElementById('vd-discount-code').textContent = d.discount_code || 'Offer unlocked!';
                    self.hideError();
                    self.log('Verification successful! Discount code: ' + (d.discount_code || 'N/A'));
                } else {
                    var errorMsg = d.detail || 'Invalid code. Please try again.';
                    self.showError(errorMsg);
                    self.log('Verification failed: ' + errorMsg, d);
                }
            }).catch(function(e) {
                self.log('Verify OTP API error', e);
                self.showError('Verification failed. Please try again.');
            });
        },
        
        // ============== Phase 2C: Unlock Feature Support ==============
        unlockSettings: null,
        unlockLeadId: null,
        currentUnlockVin: null,
        
        fetchUnlockSettings: function(callback) {
            var self = this;
            if (this.unlockSettings) {
                callback && callback(this.unlockSettings);
                return;
            }
            
            fetch(this.config.apiUrl + '/api/public/unlock/settings?public_key=' + this.config.publicKey)
                .then(function(r) { return r.json(); })
                .then(function(settings) {
                    self.unlockSettings = settings;
                    self.log('Unlock settings loaded', settings);
                    callback && callback(settings);
                })
                .catch(function(e) {
                    self.log('Failed to load unlock settings', e);
                    callback && callback(null);
                });
        },
        
        checkUnlockStatus: function(vin, callback) {
            var self = this;
            var storageKey = 'vd_unlock_' + this.config.publicKey + '_' + vin + '_' + this.visitorId;
            
            // Check localStorage first
            try {
                var stored = localStorage.getItem(storageKey);
                if (stored) {
                    var data = JSON.parse(stored);
                    if (new Date(data.expires_at) > new Date()) {
                        self.log('Unlock found in localStorage', data);
                        callback && callback({ unlocked: true, reveal_content: data.reveal_content });
                        return;
                    }
                    localStorage.removeItem(storageKey);
                }
            } catch (e) {}
            
            // Check server
            fetch(this.config.apiUrl + '/api/public/unlock/status?public_key=' + this.config.publicKey + 
                  '&vin=' + vin + '&visitor_id=' + this.visitorId)
                .then(function(r) { return r.json(); })
                .then(function(status) {
                    self.log('Unlock status from server', status);
                    if (status.unlocked) {
                        // Save to localStorage
                        try {
                            localStorage.setItem(storageKey, JSON.stringify({
                                unlocked: true,
                                reveal_content: status.reveal_content,
                                unlocked_at: status.unlocked_at,
                                expires_at: status.expires_at
                            }));
                        } catch (e) {}
                    }
                    callback && callback(status);
                })
                .catch(function(e) {
                    self.log('Failed to check unlock status', e);
                    callback && callback({ unlocked: false });
                });
        },
        
        initUnlockTriggers: function() {
            var self = this;
            
            // Fetch settings first
            this.fetchUnlockSettings(function(settings) {
                if (!settings || !settings.enabled) {
                    self.log('Unlock feature not enabled for this dealer');
                    return;
                }
                
                // Check injection mode
                var injectionMode = settings.injection_mode || 'auto';
                self.log('Unlock injection mode: ' + injectionMode);
                
                if (injectionMode === 'auto') {
                    // TURNKEY AUTO-INJECTION MODE
                    self.initAutoInjection(settings);
                }
                
                // Also process manual triggers (backwards compatible)
                var triggers = document.querySelectorAll('[data-vd-unlock]');
                self.log('Found ' + triggers.length + ' manual unlock triggers');
                
                // Style and bind manual triggers
                triggers.forEach(function(trigger) {
                    // Skip if already processed by auto-injection
                    if (trigger.closest('.vd-auto-injected')) return;
                    
                    var vin = trigger.getAttribute('data-vd-unlock');
                    
                    // Apply CTA Template to trigger
                    self.applyCtaTemplate(trigger, settings);
                    
                    // Find the actual button in the CTA container (after template is applied)
                    var ctaContainer = document.querySelector('.vd-cta');
                    var button = ctaContainer ? ctaContainer.querySelector('.vd-unlock-btn[data-vd-vin="' + vin + '"]') : trigger;
                    
                    // Check if already unlocked
                    self.checkUnlockStatus(vin, function(status) {
                        if (status.unlocked) {
                            // Find the CTA container for this VIN
                            var unlockBtn = document.querySelector('.vd-unlock-btn[data-vd-vin="' + vin + '"]');
                            if (unlockBtn) {
                                // Update button to show unlocked state
                                unlockBtn.textContent = 'Price Unlocked ✓';
                                unlockBtn.style.backgroundColor = '#22c55e';
                                unlockBtn.disabled = true;
                                
                                // Hide the callout layer when unlocked
                                var ctaContainer = unlockBtn.closest('.vd-cta');
                                if (ctaContainer) {
                                    var callout = ctaContainer.querySelector('.vd-callout');
                                    if (callout) {
                                        callout.style.display = 'none';
                                    }
                                }
                            }
                            
                            // Show reveal content if there's a target element
                            var revealTarget = document.querySelector('[data-vd-reveal="' + vin + '"]');
                            if (revealTarget && status.reveal_content) {
                                revealTarget.innerHTML = status.reveal_content;
                                revealTarget.style.display = 'block';
                            }
                        }
                    });
                });
            });
            
            // Event delegation for unlock triggers
            document.addEventListener('click', function(e) {
                var target = e.target;
                while (target && target !== document) {
                    // Check for new 2-layer CTA structure (vd-unlock-btn with data-vd-vin)
                    if (target.classList && target.classList.contains('vd-unlock-btn') && target.hasAttribute('data-vd-vin')) {
                        var vin = target.getAttribute('data-vd-vin');
                        if (!target.disabled) {
                            e.preventDefault();
                            e.stopPropagation();
                            self.openUnlockModal(vin, target);
                        }
                        break;
                    }
                    // Legacy: check for data-vd-unlock attribute (backwards compatibility)
                    if (target.hasAttribute && target.hasAttribute('data-vd-unlock')) {
                        var vin = target.getAttribute('data-vd-unlock');
                        if (!target.disabled) {
                            e.preventDefault();
                            e.stopPropagation();
                            self.openUnlockModal(vin, target);
                        }
                        break;
                    }
                    target = target.parentNode;
                }
            }, true);
        },
        
        openUnlockModal: function(vin, triggerElement) {
            var self = this;
            this.currentUnlockVin = vin;
            
            // Get vehicle info from data attributes (support both new and legacy attribute names)
            var vehicleInfo = {
                vin: vin,
                year: triggerElement.getAttribute('data-vd-vehicle-year') || triggerElement.getAttribute('data-vehicle-year'),
                make: triggerElement.getAttribute('data-vd-vehicle-make') || triggerElement.getAttribute('data-vehicle-make'),
                model: triggerElement.getAttribute('data-vd-vehicle-model') || triggerElement.getAttribute('data-vehicle-model'),
                trim: triggerElement.getAttribute('data-vd-vehicle-trim') || triggerElement.getAttribute('data-vehicle-trim'),
                price: triggerElement.getAttribute('data-vd-vehicle-price') || triggerElement.getAttribute('data-vehicle-price'),
                stock: triggerElement.getAttribute('data-vd-stock-number') || triggerElement.getAttribute('data-stock-number')
            };
            
            this.fetchUnlockSettings(function(settings) {
                if (!settings || !settings.enabled) {
                    self.log('Cannot open unlock modal - feature not enabled');
                    return;
                }
                
                // Track event
                self.queueDemandEvent({
                    event_type: 'unlock_clicked',
                    vehicle: vin,
                    metadata: vehicleInfo
                });
                
                // Build modal HTML with dealer branding
                var modalHtml = self.buildUnlockModalHtml(settings, vehicleInfo);
                
                // Create modal
                var modal = document.createElement('div');
                modal.id = 'vd-unlock-modal';
                modal.innerHTML = modalHtml;
                document.body.appendChild(modal);
                document.body.style.overflow = 'hidden';
                
                // Bind events
                document.getElementById('vd-unlock-close').onclick = function() {
                    self.closeUnlockModal();
                };
                document.getElementById('vd-unlock-overlay').onclick = function(e) {
                    if (e.target.id === 'vd-unlock-overlay') {
                        self.closeUnlockModal();
                    }
                };
                document.getElementById('vd-unlock-submit').onclick = function() {
                    self.submitUnlockForm(settings, vehicleInfo);
                };
                
                // ESC key
                document.addEventListener('keydown', self.handleUnlockEsc);
            });
        },
        
        handleUnlockEsc: function(e) {
            if (e.key === 'Escape') {
                VD.closeUnlockModal();
            }
        },
        
        closeUnlockModal: function() {
            var modal = document.getElementById('vd-unlock-modal');
            if (modal) {
                modal.parentNode.removeChild(modal);
            }
            document.body.style.overflow = 'unset';
            document.removeEventListener('keydown', this.handleUnlockEsc);
        },
        
        buildUnlockModalHtml: function(settings, vehicleInfo) {
            var bgColor = settings.modal_background || '#ffffff';
            var primaryColor = settings.primary_color || '#2563eb';
            var buttonColor = settings.button_color || '#2563eb';
            var textColor = settings.text_color || '#ffffff';
            
            var vehicleDisplay = [vehicleInfo.year, vehicleInfo.make, vehicleInfo.model, vehicleInfo.trim]
                .filter(Boolean).join(' ');
            
            var html = '<div id="vd-unlock-overlay" style="position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;z-index:999999;padding:20px;">';
            html += '<div style="background:' + bgColor + ';width:100%;max-width:480px;max-height:90vh;overflow-y:auto;border-radius:12px;padding:32px;position:relative;box-shadow:0 20px 50px rgba(0,0,0,0.3);">';
            
            // Close button
            html += '<button id="vd-unlock-close" style="position:absolute;top:12px;right:12px;width:32px;height:32px;border:none;background:#f3f4f6;border-radius:50%;font-size:20px;cursor:pointer;color:#6b7280;">×</button>';
            
            // Logo
            if (settings.logo_url) {
                html += '<div style="text-align:center;margin-bottom:16px;"><img src="' + settings.logo_url + '" style="max-height:50px;max-width:200px;" alt="Logo"></div>';
            }
            
            // Vehicle info
            if (vehicleDisplay) {
                html += '<div style="text-align:center;margin-bottom:20px;padding:12px;background:#f9fafb;border-radius:8px;">';
                html += '<span style="display:block;font-weight:600;color:#1f2937;font-size:16px;">' + vehicleDisplay + '</span>';
                if (vehicleInfo.vin) {
                    html += '<span style="display:block;font-size:12px;color:#6b7280;margin-top:4px;font-family:monospace;">VIN: ' + vehicleInfo.vin + '</span>';
                }
                html += '</div>';
            }
            
            // Headline
            html += '<h2 id="vd-unlock-headline" style="text-align:center;font-size:24px;font-weight:700;margin:0 0 8px;color:' + primaryColor + ';">' + (settings.headline_text || 'Unlock Your Best Price') + '</h2>';
            
            // Subtext
            if (settings.subtext) {
                html += '<p style="text-align:center;color:#6b7280;margin:0 0 24px;font-size:14px;">' + settings.subtext + '</p>';
            }
            
            // Form
            html += '<div id="vd-unlock-form">';
            html += '<div style="display:flex;gap:12px;margin-bottom:16px;">';
            html += '<div style="flex:1;"><label style="display:block;font-size:14px;font-weight:500;color:#374151;margin-bottom:6px;">First Name *</label>';
            html += '<input type="text" id="vd-unlock-fname" placeholder="John" style="width:100%;padding:12px 14px;border:1px solid #d1d5db;border-radius:8px;font-size:16px;box-sizing:border-box;"></div>';
            html += '<div style="flex:1;"><label style="display:block;font-size:14px;font-weight:500;color:#374151;margin-bottom:6px;">Last Name' + (settings.require_last_name ? ' *' : '') + '</label>';
            html += '<input type="text" id="vd-unlock-lname" placeholder="Doe" style="width:100%;padding:12px 14px;border:1px solid #d1d5db;border-radius:8px;font-size:16px;box-sizing:border-box;"></div>';
            html += '</div>';
            
            html += '<div style="margin-bottom:16px;"><label style="display:block;font-size:14px;font-weight:500;color:#374151;margin-bottom:6px;">Mobile Phone *</label>';
            html += '<input type="tel" id="vd-unlock-phone" placeholder="(555) 123-4567" style="width:100%;padding:12px 14px;border:1px solid #d1d5db;border-radius:8px;font-size:16px;box-sizing:border-box;"></div>';
            
            html += '<div style="margin-bottom:16px;"><label style="display:block;font-size:14px;font-weight:500;color:#374151;margin-bottom:6px;">Email' + (settings.require_email ? ' *' : ' (Optional)') + '</label>';
            html += '<input type="email" id="vd-unlock-email" placeholder="john@example.com" style="width:100%;padding:12px 14px;border:1px solid #d1d5db;border-radius:8px;font-size:16px;box-sizing:border-box;"></div>';
            
            // TCPA consent
            html += '<div style="margin-bottom:16px;"><label style="display:flex;align-items:flex-start;gap:10px;cursor:pointer;">';
            html += '<input type="checkbox" id="vd-unlock-consent" style="width:18px;height:18px;margin-top:2px;flex-shrink:0;">';
            html += '<span style="font-size:12px;color:#6b7280;line-height:1.4;">' + (settings.disclosure_text || 'By submitting, you agree to receive calls/texts at the number provided.') + '</span>';
            html += '</label></div>';
            
            // Error message
            html += '<div id="vd-unlock-error" style="display:none;background:#fef2f2;color:#dc2626;padding:12px;border-radius:8px;font-size:14px;text-align:center;margin-bottom:16px;"></div>';
            
            // Submit button
            html += '<button id="vd-unlock-submit" style="width:100%;padding:14px 24px;border:none;border-radius:8px;font-size:16px;font-weight:600;cursor:pointer;background:' + buttonColor + ';color:' + textColor + ';">Get My Price</button>';
            html += '</div>';
            
            // Verification step (hidden initially)
            html += '<div id="vd-unlock-verify" style="display:none;">';
            html += '<h2 style="text-align:center;font-size:24px;font-weight:700;margin:0 0 8px;color:' + primaryColor + ';">Verify Your Phone</h2>';
            html += '<p id="vd-verify-subtext" style="text-align:center;color:#6b7280;margin:0 0 24px;font-size:14px;">Enter the verification code sent to your phone.</p>';
            html += '<div style="margin-bottom:16px;"><label style="display:block;font-size:14px;font-weight:500;color:#374151;margin-bottom:6px;">Verification Code *</label>';
            html += '<input type="text" id="vd-unlock-code" placeholder="123456" maxlength="6" style="width:100%;padding:12px 14px;border:1px solid #d1d5db;border-radius:8px;font-size:24px;text-align:center;letter-spacing:8px;font-weight:600;box-sizing:border-box;"></div>';
            html += '<div id="vd-unlock-verify-error" style="display:none;background:#fef2f2;color:#dc2626;padding:12px;border-radius:8px;font-size:14px;text-align:center;margin-bottom:16px;"></div>';
            html += '<button id="vd-unlock-verify-btn" style="width:100%;padding:14px 24px;border:none;border-radius:8px;font-size:16px;font-weight:600;cursor:pointer;background:' + buttonColor + ';color:' + textColor + ';">Verify & Unlock</button>';
            html += '<button id="vd-unlock-resend" style="width:100%;padding:12px;border:none;background:transparent;color:#6b7280;font-size:14px;cursor:pointer;text-decoration:underline;margin-top:12px;">Didn\'t receive a code? Resend</button>';
            html += '</div>';
            
            // Success step (hidden initially)
            html += '<div id="vd-unlock-success" style="display:none;text-align:center;">';
            html += '<div style="font-size:48px;margin-bottom:16px;">🎉</div>';
            html += '<h2 style="font-size:24px;font-weight:700;margin:0 0 24px;color:' + primaryColor + ';">Price Unlocked!</h2>';
            html += '<div id="vd-unlock-reveal" style="background:linear-gradient(135deg,#f0fdf4 0%,#dcfce7 100%);border:2px solid #22c55e;border-radius:12px;padding:24px;font-size:18px;font-weight:600;color:#166534;margin-bottom:24px;"></div>';
            html += '<p style="font-size:13px;color:#6b7280;margin-bottom:20px;">This offer is saved and will remain unlocked for 7 days.</p>';
            html += '<button id="vd-unlock-done" style="width:100%;padding:14px 24px;border:none;border-radius:8px;font-size:16px;font-weight:600;cursor:pointer;background:' + buttonColor + ';color:' + textColor + ';">Close</button>';
            html += '</div>';
            
            html += '</div></div>';
            return html;
        },
        
        submitUnlockForm: function(settings, vehicleInfo) {
            var self = this;
            var firstName = document.getElementById('vd-unlock-fname').value.trim();
            var lastName = document.getElementById('vd-unlock-lname').value.trim();
            var phone = this.normalizePhone(document.getElementById('vd-unlock-phone').value);
            var email = document.getElementById('vd-unlock-email').value.trim();
            var consent = document.getElementById('vd-unlock-consent').checked;
            
            // Validation
            if (!firstName) { this.showUnlockError('Please enter your first name'); return; }
            if (settings.require_last_name && !lastName) { this.showUnlockError('Please enter your last name'); return; }
            if (!phone || phone.length < 10) { this.showUnlockError('Please enter a valid phone number'); return; }
            if (settings.require_email && !email) { this.showUnlockError('Please enter your email'); return; }
            if (!consent) { this.showUnlockError('Please agree to the terms to continue'); return; }
            
            this.hideUnlockError();
            document.getElementById('vd-unlock-submit').disabled = true;
            document.getElementById('vd-unlock-submit').textContent = 'Submitting...';
            
            // Track event
            this.queueDemandEvent({
                event_type: 'unlock_form_submitted',
                vehicle: this.currentUnlockVin,
                metadata: { has_email: !!email }
            });
            
            fetch(this.config.apiUrl + '/api/public/unlock/submit', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    public_key: this.config.publicKey,
                    visitor_id: this.visitorId,
                    session_id: this.sessionId,
                    first_name: firstName,
                    last_name: lastName || null,
                    phone: phone,
                    email: email || null,
                    vin: this.currentUnlockVin,
                    stock_number: vehicleInfo.stock || null,
                    vehicle_year: vehicleInfo.year ? parseInt(vehicleInfo.year) : null,
                    vehicle_make: vehicleInfo.make || null,
                    vehicle_model: vehicleInfo.model || null,
                    vehicle_trim: vehicleInfo.trim || null,
                    vehicle_price: vehicleInfo.price ? parseFloat(vehicleInfo.price) : null,
                    page_url: window.location.href,
                    tcpa_consent: consent
                })
            }).then(function(r) { return r.json(); }).then(function(d) {
                self.log('Unlock submit response', d);
                
                if (d.success) {
                    self.unlockLeadId = d.lead_id;
                    
                    if (d.verification_required) {
                        // Show verification step
                        document.getElementById('vd-unlock-form').style.display = 'none';
                        document.getElementById('vd-unlock-verify').style.display = 'block';
                        document.getElementById('vd-verify-subtext').textContent = 'We sent a verification code to ' + phone;
                        
                        // Bind verify button
                        document.getElementById('vd-unlock-verify-btn').onclick = function() {
                            self.verifyUnlockCode(settings);
                        };
                        document.getElementById('vd-unlock-resend').onclick = function() {
                            self.submitUnlockForm(settings, vehicleInfo);
                        };
                    } else {
                        // Direct unlock (no verification)
                        self.showUnlockSuccess(d.reveal_content, settings);
                    }
                } else {
                    self.showUnlockError(d.detail || d.message || 'An error occurred');
                    document.getElementById('vd-unlock-submit').disabled = false;
                    document.getElementById('vd-unlock-submit').textContent = 'Get My Price';
                }
            }).catch(function(e) {
                self.log('Unlock submit error', e);
                self.showUnlockError('An error occurred. Please try again.');
                document.getElementById('vd-unlock-submit').disabled = false;
                document.getElementById('vd-unlock-submit').textContent = 'Get My Price';
            });
        },
        
        verifyUnlockCode: function(settings) {
            var self = this;
            var code = document.getElementById('vd-unlock-code').value.trim();
            
            if (!code || code.length !== 6) {
                this.showUnlockVerifyError('Please enter the 6-digit verification code');
                return;
            }
            
            document.getElementById('vd-unlock-verify-btn').disabled = true;
            document.getElementById('vd-unlock-verify-btn').textContent = 'Verifying...';
            this.hideUnlockVerifyError();
            
            fetch(this.config.apiUrl + '/api/public/unlock/verify', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    public_key: this.config.publicKey,
                    lead_id: this.unlockLeadId,
                    verification_code: code
                })
            }).then(function(r) { return r.json(); }).then(function(d) {
                self.log('Unlock verify response', d);
                
                if (d.success && d.verified) {
                    // Track events
                    self.queueDemandEvent({ event_type: 'sms_verified', vehicle: self.currentUnlockVin });
                    self.queueDemandEvent({ event_type: 'unlock_completed', vehicle: self.currentUnlockVin });
                    self.queueDemandEvent({ event_type: 'price_revealed', vehicle: self.currentUnlockVin });
                    
                    // Save to localStorage
                    try {
                        var storageKey = 'vd_unlock_' + self.config.publicKey + '_' + self.currentUnlockVin + '_' + self.visitorId;
                        localStorage.setItem(storageKey, JSON.stringify({
                            unlocked: true,
                            reveal_content: d.reveal_content,
                            unlocked_at: new Date().toISOString(),
                            expires_at: d.unlock_expires_at
                        }));
                    } catch (e) {}
                    
                    self.showUnlockSuccess(d.reveal_content, settings);
                } else {
                    self.showUnlockVerifyError(d.message || 'Invalid code. Please try again.');
                    document.getElementById('vd-unlock-verify-btn').disabled = false;
                    document.getElementById('vd-unlock-verify-btn').textContent = 'Verify & Unlock';
                }
            }).catch(function(e) {
                self.log('Unlock verify error', e);
                self.showUnlockVerifyError('Verification failed. Please try again.');
                document.getElementById('vd-unlock-verify-btn').disabled = false;
                document.getElementById('vd-unlock-verify-btn').textContent = 'Verify & Unlock';
            });
        },
        
        showUnlockSuccess: function(revealContent, settings) {
            var self = this;
            document.getElementById('vd-unlock-form').style.display = 'none';
            document.getElementById('vd-unlock-verify').style.display = 'none';
            document.getElementById('vd-unlock-success').style.display = 'block';
            document.getElementById('vd-unlock-reveal').innerHTML = revealContent || 'Contact us for your exclusive price!';
            
            document.getElementById('vd-unlock-done').onclick = function() {
                self.closeUnlockModal();
                
                // Update trigger button
                var triggers = document.querySelectorAll('[data-vd-unlock="' + self.currentUnlockVin + '"]');
                triggers.forEach(function(t) {
                    t.textContent = 'Price Unlocked ✓';
                    t.style.backgroundColor = '#22c55e';
                    t.disabled = true;
                });
                
                // Show reveal content in target element
                var revealTarget = document.querySelector('[data-vd-reveal="' + self.currentUnlockVin + '"]');
                if (revealTarget) {
                    revealTarget.innerHTML = revealContent || 'Contact us for your exclusive price!';
                    revealTarget.style.display = 'block';
                }
            };
        },
        
        showUnlockError: function(msg) {
            var el = document.getElementById('vd-unlock-error');
            if (el) { el.textContent = msg; el.style.display = 'block'; }
        },
        
        hideUnlockError: function() {
            var el = document.getElementById('vd-unlock-error');
            if (el) { el.style.display = 'none'; }
        },
        
        showUnlockVerifyError: function(msg) {
            var el = document.getElementById('vd-unlock-verify-error');
            if (el) { el.textContent = msg; el.style.display = 'block'; }
        },
        
        hideUnlockVerifyError: function() {
            var el = document.getElementById('vd-unlock-verify-error');
            if (el) { el.style.display = 'none'; }
        },
        
        // CTA Templates V3 - SVG Artwork with Outlined Text Paths
        // Templates: script_yellow_arrow, start_here_swoosh, start_here_box
        // Text is converted to SVG paths for exact visual fidelity
        ctaStylesInjected: false,
        ctaInstanceCounter: 0,
        
        injectCtaStyles: function() {
            if (this.ctaStylesInjected) return;
            this.ctaStylesInjected = true;
            
            // Inject Google Fonts for script text
            var link = document.createElement('link');
            link.rel = 'stylesheet';
            link.href = 'https://fonts.googleapis.com/css2?family=Dancing+Script:wght@600;700&display=swap';
            document.head.appendChild(link);
            
            var style = document.createElement('style');
            style.id = 'vd-cta-styles';
            style.textContent = `
                /* Verified Demand CTA Templates V3 - SVG Artwork */
                
                /* Keyframe Animations */
                @keyframes vd-pulse {
                    0%, 100% { opacity: 1; }
                    50% { opacity: 0.7; }
                }
                @keyframes vd-glow {
                    0%, 100% { filter: drop-shadow(0 0 2px var(--vd-headline, #2563eb)); }
                    50% { filter: drop-shadow(0 0 8px var(--vd-headline, #2563eb)); }
                }
                @keyframes vd-nudge {
                    0%, 100% { transform: translateX(0); }
                    50% { transform: translateX(4px); }
                }
                @keyframes vd-bounce-arrow {
                    0%, 100% { transform: translateY(0); }
                    50% { transform: translateY(3px); }
                }
                @keyframes vd-pulse-text {
                    0%, 100% { opacity: 1; transform: scale(1); }
                    50% { opacity: 0.85; transform: scale(1.02); }
                }
                
                /* Respect reduced motion */
                @media (prefers-reduced-motion: reduce) {
                    .vd-cta, .vd-cta * {
                        animation: none !important;
                        transition: none !important;
                    }
                }
                
                /* Base Container */
                .vd-cta {
                    --vd-btn-bg: #16a34a;
                    --vd-btn-text: #ffffff;
                    --vd-btn-icon: #ffffff;
                    --vd-headline: #2563eb;
                    --vd-subhead: #111827;
                    --vd-arrow: #facc15;
                    --vd-outline: transparent;
                    display: inline-flex;
                    flex-direction: column;
                    align-items: center;
                    width: 100%;
                    max-width: 360px;
                    box-sizing: border-box;
                    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
                }
                
                /* SVG Callout Container */
                .vd-callout-svg {
                    width: 100%;
                    height: auto;
                    display: block;
                    margin-bottom: 8px;
                }
                
                /* Animated SVG groups */
                .vd-svg-headline {
                    animation: vd-glow 2s ease-in-out infinite;
                }
                .vd-svg-arrow {
                    animation: vd-nudge 1.5s ease-in-out infinite;
                }
                .vd-svg-subhead {
                    animation: vd-pulse-text 2s ease-in-out infinite;
                }
                
                /* Template: script_yellow_arrow - headline blink */
                .vd-cta--script_yellow_arrow .vd-svg-headline {
                    animation: vd-pulse 2s ease-in-out infinite;
                }
                .vd-cta--script_yellow_arrow .vd-svg-arrow {
                    animation: vd-nudge 1.5s ease-in-out infinite;
                }
                
                /* Template: start_here_swoosh - swoosh arrow nudge */
                .vd-cta--start_here_swoosh .vd-svg-arrow {
                    animation: vd-nudge 1s ease-in-out infinite;
                }
                
                /* Template: start_here_box - arrow bounce & subhead pulse */
                .vd-cta--start_here_box .vd-svg-arrow {
                    animation: vd-bounce-arrow 1s ease-in-out infinite;
                }
                .vd-cta--start_here_box .vd-svg-subhead {
                    animation: vd-pulse-text 2s ease-in-out infinite;
                }
                
                /* Template: wow_price_arrow - WOW pulse & arrow swing */
                .vd-cta--wow_price_arrow .vd-wow-text {
                    animation: vd-pulse-text 1.5s ease-in-out infinite;
                }
                .vd-cta--wow_price_arrow .vd-svg-arrow {
                    animation: vd-nudge 1s ease-in-out infinite;
                }
                
                /* Button Styles */
                .vd-unlock-btn {
                    background: var(--vd-btn-bg);
                    color: var(--vd-btn-text);
                    border: none;
                    border-radius: 25px;
                    padding: 14px 28px;
                    font-size: 16px;
                    font-weight: 700;
                    cursor: pointer;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    gap: 8px;
                    width: 100%;
                    transition: transform 0.15s ease, box-shadow 0.15s ease, filter 0.15s ease;
                    box-shadow: 0 4px 14px rgba(0,0,0,0.15);
                }
                .vd-unlock-btn:hover {
                    transform: translateY(-2px);
                    box-shadow: 0 6px 20px rgba(0,0,0,0.2);
                    filter: brightness(1.05);
                }
                .vd-unlock-btn svg {
                    width: 18px;
                    height: 18px;
                    fill: var(--vd-btn-icon);
                }
                
                /* Lock badge style (for button-only templates) */
                .vd-lock-badge {
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    width: 32px;
                    height: 32px;
                    background: rgba(255,255,255,0.95);
                    border-radius: 50%;
                    margin-right: 4px;
                }
                .vd-lock-badge svg {
                    width: 16px;
                    height: 16px;
                    fill: var(--vd-btn-bg);
                }
                
                /* Template-specific button overrides */
                .vd-cta--start_here_swoosh .vd-unlock-btn {
                    border-radius: 25px;
                }
                .vd-cta--start_here_box .vd-unlock-btn {
                    border-radius: 6px;
                    border: 2px solid var(--vd-subhead);
                }
                .vd-cta--wow_price_arrow .vd-unlock-btn {
                    border-radius: 8px;
                }
                
                /* Button-only templates */
                .vd-cta--button_rounded .vd-unlock-btn {
                    border-radius: 50px;
                    padding: 16px 32px;
                    font-size: 17px;
                }
                .vd-cta--button_squared .vd-unlock-btn {
                    border-radius: 6px;
                    padding: 16px 32px;
                    font-size: 17px;
                }
            `;
            document.head.appendChild(style);
        },
        
        // Generate lock icon SVG
        getLockIconSvg: function() {
            return '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 1C8.676 1 6 3.676 6 7v2H4v14h16V9h-2V7c0-3.324-2.676-6-6-6zm-4 6c0-2.206 1.794-4 4-4s4 1.794 4 4v2H8V7zm6 10h-4v-5h4v5z"/></svg>';
        },
        
        // Top headline text variants (additive feature - 6 options)
        // If cta_script_text_key is not set, use existing default behavior
        scriptTextVariants: {
            'WANT_A_LOWER_PRICE': 'Want a Lower Price?',
            'GET_OUR_BEST_PRICE': 'Get Our Best Price!',
            'UNLOCK_YOUR_BEST_PRICE': 'Unlock Your Best Price',
            'SEE_TODAYS_PRICE': "See Today's Price",
            'CLICK_TO_REVEAL_PRICE': 'Click to Reveal Price',
            'START_HERE': 'Start Here'
        },
        
        // SVG Template 1: script_yellow_arrow
        // Top headline in script font with yellow curved arrow, green button
        // Reads cta_script_text_key if set, otherwise uses template default
        // Reads cta_headline_scale if set, otherwise uses default scale of 1.0
        getSvgScriptYellowArrow: function(colors, scriptTextKey, headlineScale) {
            var headline = colors.headline || '#2563eb';
            var arrow = colors.arrow || '#facc15';
            
            // Get headline text: use scriptTextKey if provided, otherwise default
            var headlineText = 'Get Our Best Price!';  // Default
            if (scriptTextKey && this.scriptTextVariants[scriptTextKey]) {
                headlineText = this.scriptTextVariants[scriptTextKey];
            }
            
            // Calculate scale (default 1.0, range 0.8-1.3)
            var scale = headlineScale || 1.0;
            scale = Math.max(0.8, Math.min(1.3, scale));
            
            // Adjust font size based on text length for readability
            var baseFontSize = 38;
            if (headlineText.length > 22) {
                baseFontSize = 32;
            } else if (headlineText.length > 18) {
                baseFontSize = 35;
            }
            var fontSize = Math.round(baseFontSize * scale);
            
            // Adjust viewBox height for large scales
            var viewBoxHeight = scale > 1.1 ? Math.round(70 + (scale - 1) * 30) : 70;
            var headlineY = scale > 1.1 ? Math.round(48 * scale) : 48;
            
            return '<svg class="vd-callout-svg" viewBox="0 0 360 ' + viewBoxHeight + '" preserveAspectRatio="xMidYMid meet" aria-label="' + headlineText + '">' +
                // Yellow curved arrow (left side, pointing down)
                '<g class="vd-svg-arrow">' +
                    '<path d="M50 12 C35 16, 28 30, 25 48 L32 42 M25 48 L18 40" fill="none" stroke="' + arrow + '" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>' +
                '</g>' +
                // Script text headline
                '<g class="vd-svg-headline">' +
                    '<text x="200" y="' + headlineY + '" text-anchor="middle" font-family="Dancing Script, Brush Script MT, cursive" font-size="' + fontSize + '" font-weight="700" fill="' + headline + '">' + headlineText + '</text>' +
                '</g>' +
            '</svg>';
        },
        
        // SVG Template 2: start_here_swoosh
        // "Want a Lower Price? START HERE!" with red swoosh arrow
        // scriptTextKey: optional key to switch the top script headline
        // headlineScale: optional scale factor (0.8-1.3) for the headline
        getSvgStartHereSwoosh: function(colors, scriptTextKey, headlineScale) {
            var headline = colors.headline || '#e11d48';
            var subhead = colors.subhead || '#111827';
            var arrow = colors.arrow || '#e11d48';
            
            // Get headline text from variants, fallback to default
            var headlineText = 'Want a Lower Price?';
            if (scriptTextKey && this.scriptTextVariants[scriptTextKey]) {
                headlineText = this.scriptTextVariants[scriptTextKey];
            }
            
            // Calculate scale (default 1.0, range 0.8-1.3)
            var scale = headlineScale || 1.0;
            scale = Math.max(0.8, Math.min(1.3, scale));
            
            // Base font size, adjusted for text length
            var baseFontSize = 28;
            if (headlineText.length > 22) baseFontSize = 22;
            else if (headlineText.length > 18) baseFontSize = 25;
            var fontSize = Math.round(baseFontSize * scale);
            
            // Adjust viewBox height for large scales
            var viewBoxHeight = scale > 1.1 ? Math.round(90 + (scale - 1) * 30) : 90;
            var headlineY = scale > 1.1 ? Math.round(28 * scale) : 28;
            var subheadY = headlineY + 40;
            
            return '<svg class="vd-callout-svg" viewBox="0 0 360 ' + viewBoxHeight + '" preserveAspectRatio="xMidYMid meet" aria-label="' + headlineText + ' START HERE!">' +
                // Script headline (customizable)
                '<g class="vd-svg-headline" transform="translate(180, ' + headlineY + ')">' +
                    '<text x="0" y="0" text-anchor="middle" font-family="Dancing Script, Brush Script MT, cursive" font-size="' + fontSize + '" font-weight="600" fill="' + headline + '">' + headlineText + '</text>' +
                '</g>' +
                // Bold "START HERE!" text
                '<g class="vd-svg-subhead">' +
                    '<text x="155" y="' + subheadY + '" text-anchor="middle" font-family="Arial Black, Impact, sans-serif" font-size="32" font-weight="900" fill="' + subhead + '">START HERE!</text>' +
                '</g>' +
                // Red swoosh arrow pointing down-right
                '<g class="vd-svg-arrow">' +
                    '<path d="M295 30 Q330 35, 340 55 Q345 70, 335 82 M325 70 L335 82 L348 72" fill="none" stroke="' + arrow + '" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>' +
                '</g>' +
            '</svg>';
        },
        
        // SVG Template 3: start_here_box
        // "Want a Lower Price? START HERE!" with green arrow and boxed style
        // scriptTextKey: optional key to switch the top script headline
        // headlineScale: optional scale factor (0.8-1.3) for the headline
        getSvgStartHereBox: function(colors, scriptTextKey, headlineScale) {
            var headline = colors.headline || '#16a34a';
            var subhead = colors.subhead || '#111827';
            var arrow = colors.arrow || '#16a34a';
            
            // Get headline text from variants, fallback to default
            var headlineText = 'Want a Lower Price?';
            if (scriptTextKey && this.scriptTextVariants[scriptTextKey]) {
                headlineText = this.scriptTextVariants[scriptTextKey];
            }
            
            // Calculate scale (default 1.0, range 0.8-1.3)
            var scale = headlineScale || 1.0;
            scale = Math.max(0.8, Math.min(1.3, scale));
            
            // Base font size, adjusted for text length
            var baseFontSize = 26;
            if (headlineText.length > 22) baseFontSize = 20;
            else if (headlineText.length > 18) baseFontSize = 23;
            var fontSize = Math.round(baseFontSize * scale);
            
            // Adjust viewBox height for large scales
            var viewBoxHeight = scale > 1.1 ? Math.round(85 + (scale - 1) * 25) : 85;
            var headlineY = scale > 1.1 ? Math.round(26 * scale) : 26;
            var subheadY = headlineY + 36;
            var arrowY = headlineY + 16;
            
            return '<svg class="vd-callout-svg" viewBox="0 0 360 ' + viewBoxHeight + '" preserveAspectRatio="xMidYMid meet" aria-label="' + headlineText + ' START HERE!">' +
                // Script headline (customizable)
                '<g class="vd-svg-headline" transform="translate(180, ' + headlineY + ')">' +
                    '<text x="0" y="0" text-anchor="middle" font-family="Dancing Script, Brush Script MT, cursive" font-size="' + fontSize + '" font-weight="600" fill="' + headline + '">' + headlineText + '</text>' +
                '</g>' +
                // Bold "START HERE!" text with arrow
                '<g class="vd-svg-subhead">' +
                    '<text x="158" y="' + subheadY + '" text-anchor="middle" font-family="Arial Black, Impact, sans-serif" font-size="28" font-weight="900" fill="' + subhead + '">START HERE!</text>' +
                '</g>' +
                // Down arrow next to START HERE
                '<g class="vd-svg-arrow">' +
                    '<path d="M282 ' + arrowY + ' L282 ' + (arrowY + 30) + ' M272 ' + (arrowY + 20) + ' L282 ' + (arrowY + 30) + ' L292 ' + (arrowY + 20) + '" fill="none" stroke="' + arrow + '" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>' +
                '</g>' +
            '</svg>';
        },
        
        // SVG Template 4: wow_price_arrow
        // "Want a Lower Price? GET WOW! PRICE" with curved arrow
        // scriptTextKey: optional key to switch the top script headline
        // headlineScale: optional scale factor (0.8-1.3) for the headline
        getSvgWowPriceArrow: function(colors, scriptTextKey, headlineScale) {
            var headline = colors.headline || '#374151';  // Gray for "Want a Lower Price?"
            var subhead = colors.subhead || '#dc2626';    // Red for "GET WOW! PRICE"
            var arrow = colors.arrow || '#111827';        // Black arrow
            
            // Get headline text from variants, fallback to default
            var headlineText = 'Want a Lower Price?';
            if (scriptTextKey && this.scriptTextVariants[scriptTextKey]) {
                headlineText = this.scriptTextVariants[scriptTextKey];
            }
            
            // Calculate scale (default 1.0, range 0.8-1.3)
            var scale = headlineScale || 1.0;
            scale = Math.max(0.8, Math.min(1.3, scale));
            
            // Base font size, adjusted for text length
            var baseFontSize = 20;
            if (headlineText.length > 22) baseFontSize = 16;
            else if (headlineText.length > 18) baseFontSize = 18;
            var fontSize = Math.round(baseFontSize * scale);
            
            // Adjust viewBox height for large scales
            var viewBoxHeight = scale > 1.1 ? Math.round(130 + (scale - 1) * 20) : 130;
            var headlineY = scale > 1.1 ? Math.round(24 * scale) : 24;
            
            // Generate unique marker ID to avoid conflicts with multiple instances
            var markerId = 'vdArrowHead-' + Math.random().toString(36).substr(2, 9);
            return '<svg class="vd-callout-svg" viewBox="0 0 360 ' + viewBoxHeight + '" preserveAspectRatio="xMidYMid meet" aria-label="' + headlineText + ' GET WOW! PRICE">' +
                // Define proportional arrowhead marker (scales with stroke width)
                '<defs>' +
                    '<marker id="' + markerId + '" markerUnits="strokeWidth" markerWidth="2.2" markerHeight="2.2" refX="2.0" refY="1.1" orient="auto">' +
                        '<path d="M0,0 L2.2,1.1 L0,2.2 Z" fill="' + arrow + '"/>' +
                    '</marker>' +
                '</defs>' +
                // Top question (customizable) - italicized
                '<g class="vd-svg-headline" transform="translate(180, ' + headlineY + ')">' +
                    '<text x="0" y="0" text-anchor="middle" font-family="Arial, sans-serif" font-size="' + fontSize + '" font-style="italic" fill="' + headline + '">' + headlineText + '</text>' +
                '</g>' +
                // Main "GET" text - bold red
                '<g class="vd-svg-subhead">' +
                    '<text x="100" y="58" text-anchor="middle" font-family="Arial Black, Impact, sans-serif" font-size="28" font-weight="900" fill="' + subhead + '">GET</text>' +
                '</g>' +
                // Large "WOW!" text - very bold red (largest element)
                '<g class="vd-svg-subhead vd-wow-text">' +
                    '<text x="140" y="98" text-anchor="middle" font-family="Arial Black, Impact, sans-serif" font-size="48" font-weight="900" fill="' + subhead + '">WOW!</text>' +
                '</g>' +
                // "PRICE" text below - bold red
                '<g class="vd-svg-subhead">' +
                    '<text x="180" y="122" text-anchor="middle" font-family="Arial Black, Impact, sans-serif" font-size="24" font-weight="900" fill="' + subhead + '">PRICE</text>' +
                '</g>' +
                // Black curved swoosh arrow with proportional arrowhead
                '<g class="vd-svg-arrow">' +
                    '<path d="M260 40 C300 45, 320 70, 310 105" fill="none" stroke="' + arrow + '" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" marker-end="url(#' + markerId + ')"/>' +
                '</g>' +
            '</svg>';
        },
        
        // Parse cta_colors JSON safely
        parseCtaColors: function(ctaColorsJson, fallbackSettings) {
            var colors = {
                btn_bg: fallbackSettings.button_color || fallbackSettings.primary_color || '#16a34a',
                btn_text: fallbackSettings.text_color || '#ffffff',
                btn_icon: fallbackSettings.text_color || '#ffffff',
                headline: fallbackSettings.accent_color || '#2563eb',
                subhead: '#111827',
                arrow: fallbackSettings.accent_color || '#facc15',
                outline: 'transparent'
            };
            
            if (ctaColorsJson) {
                try {
                    var parsed = typeof ctaColorsJson === 'string' ? JSON.parse(ctaColorsJson) : ctaColorsJson;
                    if (parsed.btn_bg) colors.btn_bg = parsed.btn_bg;
                    if (parsed.btn_text) colors.btn_text = parsed.btn_text;
                    if (parsed.btn_icon) colors.btn_icon = parsed.btn_icon;
                    if (parsed.headline) colors.headline = parsed.headline;
                    if (parsed.subhead) colors.subhead = parsed.subhead;
                    if (parsed.arrow) colors.arrow = parsed.arrow;
                    if (parsed.outline) colors.outline = parsed.outline;
                } catch (e) {
                    this.log('Failed to parse cta_colors JSON', e);
                }
            }
            
            return colors;
        },
        
        // Apply CTA Template to a trigger element
        applyCtaTemplate: function(trigger, settings) {
            var self = this;
            this.injectCtaStyles();
            
            // Generate unique instance ID
            var instanceId = 'vd-' + (++this.ctaInstanceCounter);
            
            // Get template ID (new field) or fallback to legacy mapping
            var templateId = settings.cta_template_id || this.mapLegacyTemplate(settings.cta_template) || 'script_yellow_arrow';
            
            // Validate template - fallback to script_yellow_arrow if invalid
            var validTemplates = ['script_yellow_arrow', 'start_here_swoosh', 'start_here_box', 'wow_price_arrow', 'button_rounded', 'button_squared'];
            if (!validTemplates.includes(templateId)) {
                self.log('Unknown template "' + templateId + '", falling back to script_yellow_arrow');
                templateId = 'script_yellow_arrow';
            }
            
            // Get script text key (additive feature - optional)
            // If not set, SVG function uses its default headline
            var scriptTextKey = settings.cta_script_text_key || null;
            
            // Get headline scale (additive feature - optional)
            // If not set, SVG function uses default scale of 1.0
            var headlineScale = parseFloat(settings.cta_headline_scale) || 1.0;
            headlineScale = Math.max(0.8, Math.min(1.3, headlineScale));
            
            // Parse colors from cta_colors JSON or fallback to legacy color fields
            var colors = this.parseCtaColors(settings.cta_colors, settings);
            
            // Get button text
            var buttonText = settings.button_text || 'Unlock Instant Price';
            
            // Check if already wrapped in our CTA container
            var ctaContainer = trigger.closest('.vd-cta');
            if (ctaContainer) {
                return; // Already processed
            }
            
            // Create the CTA structure
            var container = document.createElement('div');
            container.className = 'vd-cta vd-cta--' + templateId;
            container.id = instanceId;
            
            // Apply CSS custom properties for colors
            container.style.setProperty('--vd-btn-bg', colors.btn_bg);
            container.style.setProperty('--vd-btn-text', colors.btn_text);
            container.style.setProperty('--vd-btn-icon', colors.btn_icon);
            container.style.setProperty('--vd-headline', colors.headline);
            container.style.setProperty('--vd-subhead', colors.subhead);
            container.style.setProperty('--vd-arrow', colors.arrow);
            container.style.setProperty('--vd-outline', colors.outline);
            
            // Create SVG callout based on template
            var svgHtml = '';
            switch(templateId) {
                case 'script_yellow_arrow':
                    svgHtml = this.getSvgScriptYellowArrow(colors, scriptTextKey, headlineScale);
                    break;
                case 'start_here_swoosh':
                    svgHtml = this.getSvgStartHereSwoosh(colors, scriptTextKey, headlineScale);
                    break;
                case 'start_here_box':
                    svgHtml = this.getSvgStartHereBox(colors, scriptTextKey, headlineScale);
                    break;
                case 'wow_price_arrow':
                    svgHtml = this.getSvgWowPriceArrow(colors, scriptTextKey, headlineScale);
                    break;
                case 'button_rounded':
                case 'button_squared':
                    // No SVG callout for button-only templates
                    svgHtml = '';
                    break;
            }
            
            // Insert SVG (only if there's content)
            if (svgHtml) {
                var svgWrapper = document.createElement('div');
                svgWrapper.innerHTML = svgHtml;
                container.appendChild(svgWrapper.firstChild);
            }
            
            // Create button with badge-style lock icon for button-only templates
            var button = document.createElement('button');
            button.className = 'vd-unlock-btn';
            
            if (templateId === 'button_rounded' || templateId === 'button_squared') {
                // Badge-style button with circular lock icon
                button.innerHTML = '<span class="vd-lock-badge">' + this.getLockIconSvg() + '</span> <span>' + buttonText + '</span>';
            } else {
                // Standard button with inline lock icon
                button.innerHTML = this.getLockIconSvg() + ' <span>' + buttonText + '</span>';
            }
            
            // Add button to container
            container.appendChild(button);
            
            // Copy data attributes from trigger to button
            var dataAttrs = trigger.attributes;
            for (var i = 0; i < dataAttrs.length; i++) {
                var attr = dataAttrs[i];
                if (attr.name.startsWith('data-vd-')) {
                    button.setAttribute(attr.name, attr.value);
                }
            }
            
            // Add VIN as data attribute
            var vin = trigger.getAttribute('data-vd-unlock');
            if (vin) {
                button.setAttribute('data-vd-vin', vin);
            }
            
            // Add click handler
            button.addEventListener('click', function(e) {
                e.preventDefault();
                var vinAttr = button.getAttribute('data-vd-vin') || button.getAttribute('data-vd-unlock');
                self.openUnlockModal(vinAttr, button);
            });
            
            // Replace the trigger with our container
            trigger.parentNode.replaceChild(container, trigger);
            
            self.log('Applied CTA template: ' + templateId + ' (instance: ' + instanceId + ')');
        },
        
        // Map legacy template names to new template IDs
        mapLegacyTemplate: function(legacyTemplate) {
            var mapping = {
                'best_price_script': 'script_yellow_arrow',
                'start_here_swoosh': 'start_here_swoosh',
                'start_here_boxed': 'start_here_box',
                'start_here_bold_arrow': 'start_here_swoosh',
                'minimal_directional': 'script_yellow_arrow'
            };
            return mapping[legacyTemplate] || null;
        },
        
        // ============== TURNKEY AUTO-INJECTION SYSTEM ==============
        // Auto-detects vehicle cards and injects CTAs without manual triggers
        
        autoInjection: {
            enabled: false,
            settings: null,
            siteAdapter: null,
            injectedVins: new Set(),
            observer: null,
            pageType: null,
            stats: { found: 0, injected: 0, skipped: 0 },
            // P1.1 FIX: Always track state even if initially disabled
            initialized: false,
            bootstrapComplete: false,
            firstSuccessfulMount: false,
            bootstrapStartTime: 0,
            maxBootstrapTime: 10000,
            pollInterval: 500,
            attemptCount: 0
        },
        
        initAutoInjection: function(settings) {
            var self = this;
            
            // P1.1 FIX: Store settings even if disabled (needed for SPA navigation)
            self.autoInjection.settings = settings;
            self.autoInjection.initialized = true;
            
            // P1.1 FIX: Always setup observer for SPA navigation (even on non-inventory pages)
            // This ensures we catch vehicle cards when user navigates to inventory
            self.setupAutoInjectionObserver();
            
            if (!settings.enabled) {
                self.log('[AUTO] Unlock feature disabled, but observer active for SPA nav');
                return;
            }
            
            if (settings.injection_mode !== 'auto') {
                self.log('[AUTO] Injection mode is "manual", observer still active for SPA nav');
                return;
            }
            
            self.autoInjection.enabled = true;
            
            // P1.1 FIX: Initialize bootstrap state
            self.autoInjection.bootstrapComplete = false;
            self.autoInjection.firstSuccessfulMount = false;
            self.autoInjection.bootstrapStartTime = Date.now();
            self.autoInjection.maxBootstrapTime = 10000;  // 10 second max
            self.autoInjection.pollInterval = 500;  // Poll every 500ms
            self.autoInjection.attemptCount = 0;
            
            // Parse site adapter if provided
            if (settings.site_adapter) {
                try {
                    self.autoInjection.siteAdapter = JSON.parse(settings.site_adapter);
                    self.log('[AUTO] Site adapter loaded', self.autoInjection.siteAdapter);
                } catch(e) {
                    self.log('[AUTO] Failed to parse site_adapter JSON', e);
                }
            }
            
            // Detect page type
            self.autoInjection.pageType = self.detectPageTypeAdvanced();
            self.log('[AUTO] === Starting Auto-Injection (P1.1 Bootstrap) ===');
            self.log('[AUTO] Page type: ' + self.autoInjection.pageType);
            self.log('[AUTO] URL: ' + window.location.href);
            
            // P1.1 FIX: Setup MutationObserver FIRST (before any scans)
            self.setupAutoInjectionObserver();
            
            // P1.1 FIX: Multi-stage bootstrap sequence
            self.runBootstrapSequence();
        },
        
        // P1.1 FIX: Bootstrap sequence for reliable SPA detection
        runBootstrapSequence: function() {
            var self = this;
            
            self.log('[BOOTSTRAP] Starting bootstrap sequence');
            
            // Stage 1: Immediate scan
            self.attemptScan('immediate');
            
            // Stage 2: DOMContentLoaded (if not already fired)
            if (document.readyState === 'loading') {
                document.addEventListener('DOMContentLoaded', function() {
                    if (!self.autoInjection.firstSuccessfulMount) {
                        self.attemptScan('DOMContentLoaded');
                    }
                });
            }
            
            // Stage 3: window.load
            window.addEventListener('load', function() {
                if (!self.autoInjection.firstSuccessfulMount) {
                    self.attemptScan('window.load');
                }
            });
            
            // Stage 4: requestAnimationFrame x2 (after paint)
            requestAnimationFrame(function() {
                requestAnimationFrame(function() {
                    if (!self.autoInjection.firstSuccessfulMount) {
                        self.attemptScan('rAF');
                    }
                });
            });
            
            // Stage 5: Polling loop until success or timeout
            self.startBootstrapPolling();
        },
        
        // P1.1 FIX: Polling loop that continues until CTA mounted or timeout
        startBootstrapPolling: function() {
            var self = this;
            
            function poll() {
                var elapsed = Date.now() - self.autoInjection.bootstrapStartTime;
                
                // Success condition: at least 1 CTA mounted
                if (self.autoInjection.firstSuccessfulMount) {
                    self.log('[BOOTSTRAP] SUCCESS - CTA mounted after ' + elapsed + 'ms');
                    self.autoInjection.bootstrapComplete = true;
                    return;
                }
                
                // Timeout condition
                if (elapsed > self.autoInjection.maxBootstrapTime) {
                    self.log('[BOOTSTRAP] TIMEOUT after ' + elapsed + 'ms - relying on MutationObserver');
                    self.autoInjection.bootstrapComplete = true;
                    return;
                }
                
                // Attempt scan
                self.attemptScan('poll-' + Math.round(elapsed/1000) + 's');
                
                // Schedule next poll
                setTimeout(poll, self.autoInjection.pollInterval);
            }
            
            // Start polling after initial delay
            setTimeout(poll, 300);
        },
        
        // P1.1 FIX: Single scan attempt with detailed logging
        attemptScan: function(source) {
            var self = this;
            self.autoInjection.attemptCount++;
            
            var cardsFound = self.countVehicleCards();
            var elapsed = Date.now() - self.autoInjection.bootstrapStartTime;
            
            self.log('[BOOTSTRAP] Attempt #' + self.autoInjection.attemptCount + 
                     ' (' + source + ') @ ' + elapsed + 'ms | URL: ' + window.location.pathname +
                     ' | Cards in DOM: ' + cardsFound);
            
            // Only run scan if cards exist
            if (cardsFound > 0) {
                var result = self.runAutoInjectionScan();
                var mounted = result ? result.injected : self.autoInjection.stats.injected;
                
                self.log('[BOOTSTRAP] Scan result: ' + cardsFound + ' cards, ' + mounted + ' CTAs mounted');
                
                if (mounted > 0) {
                    self.autoInjection.firstSuccessfulMount = true;
                    self.log('[BOOTSTRAP] First successful mount achieved!');
                }
            } else {
                self.log('[BOOTSTRAP] No cards in DOM yet, waiting...');
            }
        },
        
        // P1.1: Helper to count vehicle cards without injecting
        countVehicleCards: function() {
            var selectors = [
                '[data-vd-vin]',
                '[data-vin]', 
                '[data-vehicle-vin]',
                '[data-stock-vin]',
                '.vehicle-card',
                '.inventory-item',
                '.vehicle-listing',
                '.srp-listing',
                'article[itemtype*="Vehicle"]'
            ];
            
            var cards = document.querySelectorAll(selectors.join(', '));
            // Filter out already-injected CTAs
            var count = 0;
            for (var i = 0; i < cards.length; i++) {
                if (!cards[i].closest('.vd-auto-injected') && !cards[i].classList.contains('vd-auto-injected')) {
                    count++;
                }
            }
            return count;
        },
        
        detectPageTypeAdvanced: function() {
            var path = window.location.pathname.toLowerCase();
            var url = window.location.href.toLowerCase();
            
            // Check for VDP indicators
            var vdpPatterns = [
                /\/vehicle\//i,
                /\/vdp\//i,
                /\/(new|used|certified)-\d{4}-/i,
                /\/inventory\/[a-z0-9-]+$/i,
                /\/car\/[^/]+$/i,
                /vin=/i,
                /vehicleid=/i
            ];
            
            for (var i = 0; i < vdpPatterns.length; i++) {
                if (vdpPatterns[i].test(path) || vdpPatterns[i].test(url)) {
                    return 'VDP';
                }
            }
            
            // Check for SRP indicators
            var srpPatterns = [
                /\/inventory/i,
                /\/search/i,
                /\/listings/i,
                /\/vehicles/i,
                /\/new-cars/i,
                /\/used-cars/i,
                /\/cars-for-sale/i,
                /\/specials/i
            ];
            
            for (var j = 0; j < srpPatterns.length; j++) {
                if (srpPatterns[j].test(path)) {
                    return 'SRP';
                }
            }
            
            // Heuristic: count potential vehicle cards
            var potentialCards = document.querySelectorAll('[data-vd-vin], [data-vin], [data-vehicle-vin], [data-stock-vin], .vehicle-card, .inventory-item, .vehicle-listing, .srp-listing, article[itemtype*="Vehicle"]');
            if (potentialCards.length > 3) {
                return 'SRP';
            } else if (potentialCards.length === 1) {
                return 'VDP';
            }
            
            return 'unknown';
        },
        
        runAutoInjectionScan: function() {
            var self = this;
            
            // P1.1: Log scan start with timing
            var scanStartTime = Date.now();
            self.log('[AUTO] === Scan Started ===');
            
            // Reset stats for this scan
            var prevStats = Object.assign({}, self.autoInjection.stats);
            self.autoInjection.stats = { found: 0, injected: 0, skipped: 0 };
            
            if (self.autoInjection.pageType === 'VDP') {
                self.scanVdpPage();
            } else if (self.autoInjection.pageType === 'SRP') {
                self.scanSrpPage();
            } else {
                // Try both
                self.scanSrpPage();
                if (self.autoInjection.stats.injected === 0) {
                    self.scanVdpPage();
                }
            }
            
            var scanDuration = Date.now() - scanStartTime;
            self.log('[AUTO] === Scan Complete (' + scanDuration + 'ms) ===');
            self.log('[AUTO] Results: ' + self.autoInjection.stats.found + ' cards found, ' + 
                     self.autoInjection.stats.injected + ' CTAs mounted, ' + 
                     self.autoInjection.stats.skipped + ' skipped');
            
            // P1.1: Return results for retry logic
            return {
                found: self.autoInjection.stats.found,
                injected: self.autoInjection.stats.injected,
                skipped: self.autoInjection.stats.skipped,
                duration: scanDuration
            };
        },
        
        scanSrpPage: function() {
            var self = this;
            var adapter = self.autoInjection.siteAdapter || {};
            
            // Get vehicle cards using custom selector or combined heuristics
            var vehicleCards = new Set();
            var foundSelectors = [];
            
            if (adapter.srp_vehicle_card_selector) {
                document.querySelectorAll(adapter.srp_vehicle_card_selector).forEach(function(c) {
                    vehicleCards.add(c);
                });
                self.log('[AUTO] Using custom SRP selector: ' + adapter.srp_vehicle_card_selector);
            } else {
                // Heuristic selectors for common dealer website patterns
                // Process ALL selectors to catch different card types
                var heuristicSelectors = [
                    '[data-vd-vin]',
                    '[data-vin]',
                    '[data-vehicle-vin]',
                    '[data-stock-vin]',
                    '.vehicle-card',
                    '.inventory-item',
                    '.vehicle-listing',
                    '.srp-listing',
                    '.listing-item',
                    '.inventory-listing',
                    '.vehicle-result',
                    'article.vehicle',
                    'div[class*="vehicle-card"]',
                    'div[class*="inventory-item"]',
                    'div[class*="srp-"]'
                ];
                
                for (var i = 0; i < heuristicSelectors.length; i++) {
                    var found = document.querySelectorAll(heuristicSelectors[i]);
                    if (found.length > 0) {
                        found.forEach(function(c) {
                            vehicleCards.add(c);
                        });
                        foundSelectors.push(heuristicSelectors[i] + '(' + found.length + ')');
                    }
                }
                
                if (foundSelectors.length > 0) {
                    self.log('[AUTO] Heuristics matched: ' + foundSelectors.join(', ') + ' | Total unique: ' + vehicleCards.size);
                }
            }
            
            self.autoInjection.stats.found = vehicleCards.size;
            
            // Process each vehicle card (convert Set to Array)
            var cardsArray = Array.from(vehicleCards);
            cardsArray.forEach(function(card) {
                self.processVehicleCard(card, adapter);
            });
        },
        
        scanVdpPage: function() {
            var self = this;
            var adapter = self.autoInjection.siteAdapter || {};
            
            // Extract VIN for VDP page
            var vin = self.extractVinFromPage(adapter);
            
            if (!vin) {
                self.log('[AUTO] VDP: Could not extract VIN from page');
                return;
            }
            
            // Check if already injected
            if (self.autoInjection.injectedVins.has(vin)) {
                self.log('[AUTO] VDP: VIN already has CTA: ' + vin);
                self.autoInjection.stats.skipped++;
                return;
            }
            
            self.autoInjection.stats.found = 1;
            
            // Find insertion point
            var insertionPoint = self.findVdpInsertionPoint(adapter);
            
            if (!insertionPoint) {
                self.log('[AUTO] VDP: No suitable insertion point found');
                self.autoInjection.stats.skipped++;
                return;
            }
            
            // Extract vehicle info
            var vehicleInfo = self.extractVehicleInfoFromPage();
            
            // Inject CTA
            self.injectCta(insertionPoint, vin, vehicleInfo, 'VDP');
        },
        
        processVehicleCard: function(card, adapter) {
            var self = this;
            
            // Skip if already processed
            if (card.getAttribute('data-vd-injected') === '1') {
                self.autoInjection.stats.skipped++;
                return;
            }
            
            // Skip if card already has a manual unlock trigger
            if (card.querySelector('[data-vd-unlock]')) {
                self.log('[AUTO] SRP: Card has manual trigger, skipping auto-inject');
                card.setAttribute('data-vd-injected', '1');
                self.autoInjection.stats.skipped++;
                return;
            }
            
            // Extract VIN from card
            var vin = self.extractVinFromCard(card, adapter);
            
            if (!vin) {
                self.log('[AUTO] SRP: Could not extract VIN from card');
                self.autoInjection.stats.skipped++;
                return;
            }
            
            // Check if this VIN already has CTA
            if (self.autoInjection.injectedVins.has(vin)) {
                self.log('[AUTO] SRP: VIN already has CTA: ' + vin);
                self.autoInjection.stats.skipped++;
                card.setAttribute('data-vd-injected', '1');
                return;
            }
            
            // Find insertion point within card
            var insertionPoint = self.findCardInsertionPoint(card, adapter);
            
            if (!insertionPoint) {
                self.log('[AUTO] SRP: No insertion point in card for VIN: ' + vin);
                self.autoInjection.stats.skipped++;
                return;
            }
            
            // Extract vehicle info
            var vehicleInfo = self.extractVehicleInfoFromCard(card);
            
            // Inject CTA
            self.injectCta(insertionPoint, vin, vehicleInfo, 'SRP');
            
            // Mark card as processed
            card.setAttribute('data-vd-injected', '1');
        },
        
        extractVinFromCard: function(card, adapter) {
            var self = this;
            var vin = null;
            var method = null;
            
            // Method A: DOM attributes (check data-vd-vin first for our standard)
            var attrNames = ['data-vd-vin', 'data-vin', 'data-vehicle-vin', 'data-stock-vin', 'data-listing-vin', 'data-vehicleid'];
            for (var i = 0; i < attrNames.length; i++) {
                vin = card.getAttribute(attrNames[i]);
                if (vin && self.isValidVin(vin)) {
                    method = 'attr:' + attrNames[i];
                    break;
                }
            }
            
            // Scan all attributes for VIN pattern
            if (!vin) {
                var attrs = card.attributes;
                for (var j = 0; j < attrs.length; j++) {
                    var val = attrs[j].value;
                    if (val && self.isValidVin(val)) {
                        vin = val;
                        method = 'attr:' + attrs[j].name;
                        break;
                    }
                }
            }
            
            // Method B: Link/URL extraction
            if (!vin) {
                var links = card.querySelectorAll('a[href]');
                for (var k = 0; k < links.length; k++) {
                    var href = links[k].getAttribute('href') || '';
                    var extracted = self.extractVinFromUrl(href);
                    if (extracted) {
                        vin = extracted;
                        method = 'url';
                        break;
                    }
                }
            }
            
            // Method C: Search text content for VIN pattern
            if (!vin) {
                var textContent = card.textContent || '';
                var vinMatch = textContent.match(/\b[A-HJ-NPR-Z0-9]{17}\b/gi);
                if (vinMatch && vinMatch.length > 0) {
                    vin = vinMatch[0].toUpperCase();
                    method = 'text';
                }
            }
            
            if (vin) {
                self.log('[AUTO] Extracted VIN: ' + vin + ' (method: ' + method + ')');
            }
            
            return vin;
        },
        
        extractVinFromPage: function(adapter) {
            var self = this;
            var vin = null;
            
            // Method A: JSON-LD
            var jsonLdScripts = document.querySelectorAll('script[type="application/ld+json"]');
            for (var i = 0; i < jsonLdScripts.length; i++) {
                try {
                    var data = JSON.parse(jsonLdScripts[i].textContent);
                    if (data.vehicleIdentificationNumber) {
                        vin = data.vehicleIdentificationNumber;
                        self.log('[AUTO] VIN from JSON-LD: ' + vin);
                        return vin;
                    }
                    if (data['@graph']) {
                        for (var j = 0; j < data['@graph'].length; j++) {
                            if (data['@graph'][j].vehicleIdentificationNumber) {
                                vin = data['@graph'][j].vehicleIdentificationNumber;
                                self.log('[AUTO] VIN from JSON-LD @graph: ' + vin);
                                return vin;
                            }
                        }
                    }
                } catch(e) {}
            }
            
            // Method B: URL parsing
            vin = self.extractVinFromUrl(window.location.href);
            if (vin) {
                self.log('[AUTO] VIN from URL: ' + vin);
                return vin;
            }
            
            // Method C: DOM attributes
            var attrSelectors = ['[data-vin]', '[data-vehicle-vin]', '[data-vehicleid]', '[itemtype*="Vehicle"] [itemprop="vehicleIdentificationNumber"]'];
            for (var k = 0; k < attrSelectors.length; k++) {
                var el = document.querySelector(attrSelectors[k]);
                if (el) {
                    vin = el.getAttribute('data-vin') || el.getAttribute('data-vehicle-vin') || el.getAttribute('data-vehicleid') || el.textContent.trim();
                    if (self.isValidVin(vin)) {
                        self.log('[AUTO] VIN from selector ' + attrSelectors[k] + ': ' + vin);
                        return vin;
                    }
                }
            }
            
            // Method D: Text scan (VDP pages often display VIN)
            var vinContainers = document.querySelectorAll('.vin, .vehicle-vin, [class*="vin"], [id*="vin"]');
            for (var m = 0; m < vinContainers.length; m++) {
                var text = vinContainers[m].textContent || '';
                var match = text.match(/\b[A-HJ-NPR-Z0-9]{17}\b/gi);
                if (match && match.length > 0) {
                    vin = match[0].toUpperCase();
                    self.log('[AUTO] VIN from text scan: ' + vin);
                    return vin;
                }
            }
            
            return null;
        },
        
        extractVinFromUrl: function(url) {
            var self = this;
            
            // Query string patterns: ?vin=XXX, ?vehicleId=XXX
            var qsMatch = url.match(/[?&](vin|vehicleid|vehicle_id)=([A-HJ-NPR-Z0-9]{17})/i);
            if (qsMatch && self.isValidVin(qsMatch[2])) {
                return qsMatch[2].toUpperCase();
            }
            
            // Path patterns: /vehicle/XXXXX, /inventory/XXXXX
            var pathMatch = url.match(/\/(vehicle|inventory|vdp|car)\/([A-HJ-NPR-Z0-9]{17})(?:\/|$|\?)/i);
            if (pathMatch && self.isValidVin(pathMatch[2])) {
                return pathMatch[2].toUpperCase();
            }
            
            // Generic: find 17-char VIN pattern in URL
            var genericMatch = url.match(/[A-HJ-NPR-Z0-9]{17}/gi);
            if (genericMatch) {
                for (var i = 0; i < genericMatch.length; i++) {
                    if (self.isValidVin(genericMatch[i])) {
                        return genericMatch[i].toUpperCase();
                    }
                }
            }
            
            return null;
        },
        
        isValidVin: function(vin) {
            if (!vin || typeof vin !== 'string') return false;
            vin = vin.toUpperCase().trim();
            // VIN must be exactly 17 chars, no I, O, Q allowed
            return /^[A-HJ-NPR-Z0-9]{17}$/.test(vin);
        },
        
        extractVehicleInfoFromCard: function(card) {
            var info = {};
            
            // Try common attribute patterns
            info.year = card.getAttribute('data-year') || card.getAttribute('data-vehicle-year');
            info.make = card.getAttribute('data-make') || card.getAttribute('data-vehicle-make');
            info.model = card.getAttribute('data-model') || card.getAttribute('data-vehicle-model');
            info.trim = card.getAttribute('data-trim') || card.getAttribute('data-vehicle-trim');
            info.price = card.getAttribute('data-price') || card.getAttribute('data-vehicle-price');
            info.stock = card.getAttribute('data-stock') || card.getAttribute('data-stock-number');
            
            // Try to extract from text content if not in attributes
            if (!info.year || !info.make || !info.model) {
                var titleEl = card.querySelector('.vehicle-title, .listing-title, h2, h3, .title, [class*="title"]');
                if (titleEl) {
                    var titleText = titleEl.textContent.trim();
                    // Pattern: "2024 Toyota Camry SE"
                    var match = titleText.match(/(\d{4})\s+([A-Za-z]+)\s+([A-Za-z0-9]+)/);
                    if (match) {
                        info.year = info.year || match[1];
                        info.make = info.make || match[2];
                        info.model = info.model || match[3];
                    }
                }
            }
            
            return info;
        },
        
        extractVehicleInfoFromPage: function() {
            var info = {};
            
            // JSON-LD
            var jsonLdScripts = document.querySelectorAll('script[type="application/ld+json"]');
            for (var i = 0; i < jsonLdScripts.length; i++) {
                try {
                    var data = JSON.parse(jsonLdScripts[i].textContent);
                    var vehicle = data['@type'] === 'Vehicle' ? data : (data['@graph'] || []).find(function(item) { return item['@type'] === 'Vehicle'; });
                    if (vehicle) {
                        info.year = vehicle.modelDate || vehicle.vehicleModelDate;
                        info.make = vehicle.brand ? (vehicle.brand.name || vehicle.brand) : vehicle.manufacturer;
                        info.model = vehicle.model;
                        info.price = vehicle.offers ? vehicle.offers.price : null;
                        break;
                    }
                } catch(e) {}
            }
            
            // Meta tags
            if (!info.year) info.year = document.querySelector('meta[property="vehicle:year"]')?.content;
            if (!info.make) info.make = document.querySelector('meta[property="vehicle:make"]')?.content;
            if (!info.model) info.model = document.querySelector('meta[property="vehicle:model"]')?.content;
            
            // Title parsing
            if (!info.year || !info.make || !info.model) {
                var title = document.title;
                var match = title.match(/(\d{4})\s+([A-Za-z]+)\s+([A-Za-z0-9]+)/);
                if (match) {
                    info.year = info.year || match[1];
                    info.make = info.make || match[2];
                    info.model = info.model || match[3];
                }
            }
            
            return info;
        },
        
        findCardInsertionPoint: function(card, adapter) {
            var self = this;
            
            // Custom selector
            if (adapter.srp_cta_container_selector) {
                var custom = card.querySelector(adapter.srp_cta_container_selector);
                if (custom) return { element: custom, position: 'append' };
            }
            
            // Priority 1: Near price
            var priceSelectors = ['.price', '.vehicle-price', '.listing-price', '[class*="price"]', '.msrp', '.sale-price'];
            if (adapter.srp_price_selector) {
                priceSelectors.unshift(adapter.srp_price_selector);
            }
            for (var i = 0; i < priceSelectors.length; i++) {
                var priceEl = card.querySelector(priceSelectors[i]);
                if (priceEl) {
                    return { element: priceEl.parentNode, position: 'append' };
                }
            }
            
            // Priority 2: Near CTA buttons
            var ctaSelectors = ['.cta', '.vehicle-cta', '.listing-cta', '.buttons', '.actions', '[class*="cta"]', '[class*="button"]'];
            for (var j = 0; j < ctaSelectors.length; j++) {
                var ctaEl = card.querySelector(ctaSelectors[j]);
                if (ctaEl) {
                    return { element: ctaEl, position: 'before' };
                }
            }
            
            // Fallback: end of card
            return { element: card, position: 'append' };
        },
        
        findVdpInsertionPoint: function(adapter) {
            var self = this;
            
            // Custom selector
            if (adapter && adapter.vdp_cta_container_selector) {
                var custom = document.querySelector(adapter.vdp_cta_container_selector);
                if (custom) return { element: custom, position: 'append' };
            }
            
            // Priority 1: Near price section
            var priceSelectors = ['.price-section', '.vehicle-price', '.vdp-price', '#price', '[class*="price-container"]', '.pricing'];
            if (adapter && adapter.vdp_price_selector) {
                priceSelectors.unshift(adapter.vdp_price_selector);
            }
            for (var i = 0; i < priceSelectors.length; i++) {
                var priceEl = document.querySelector(priceSelectors[i]);
                if (priceEl) {
                    return { element: priceEl.parentNode, position: 'append' };
                }
            }
            
            // Priority 2: Near CTA buttons
            var ctaSelectors = ['.vdp-cta', '.vehicle-cta', '#cta-buttons', '.action-buttons', '[class*="cta-container"]'];
            for (var j = 0; j < ctaSelectors.length; j++) {
                var ctaEl = document.querySelector(ctaSelectors[j]);
                if (ctaEl) {
                    return { element: ctaEl, position: 'before' };
                }
            }
            
            // Priority 3: Main content area above fold
            var mainSelectors = ['main', '#main-content', '.vdp-content', '.vehicle-details', 'article'];
            for (var k = 0; k < mainSelectors.length; k++) {
                var mainEl = document.querySelector(mainSelectors[k]);
                if (mainEl) {
                    return { element: mainEl, position: 'prepend' };
                }
            }
            
            return null;
        },
        
        injectCta: function(insertionPoint, vin, vehicleInfo, source) {
            var self = this;
            var settings = self.autoInjection.settings;
            
            // P1 Hardening: Idempotent injection - check if CTA already exists for this VIN
            var ctaId = 'vd-cta-' + vin + '-' + source;
            if (self.injectedCTAIds[ctaId]) {
                self.log('[AUTO] CTA already injected for ' + vin + ' (' + source + '), skipping');
                return false;  // Return false to indicate no injection
            }
            
            // Also check DOM for existing CTA with this VIN (in case of page refresh)
            var existingCta = document.querySelector('[data-vd-cta-id="' + ctaId + '"]');
            if (existingCta) {
                self.log('[AUTO] CTA already exists in DOM for ' + vin + ', skipping');
                self.injectedCTAIds[ctaId] = true;
                return false;
            }
            
            // Create wrapper with isolation
            var wrapper = document.createElement('div');
            wrapper.className = 'vd-auto-injected';
            wrapper.setAttribute('data-vd-vin', vin);
            wrapper.setAttribute('data-vd-source', source);
            wrapper.setAttribute('data-vd-cta-id', ctaId);  // P1: Track CTA ID for idempotency
            
            // CSS isolation styles
            wrapper.style.cssText = 'all: initial; display: block; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; margin: 12px 0; position: relative; z-index: 10;';
            
            // Create trigger element that applyCtaTemplate expects
            var trigger = document.createElement('div');
            trigger.setAttribute('data-vd-unlock', vin);
            trigger.setAttribute('data-vd-vehicle-year', vehicleInfo.year || '');
            trigger.setAttribute('data-vd-vehicle-make', vehicleInfo.make || '');
            trigger.setAttribute('data-vd-vehicle-model', vehicleInfo.model || '');
            trigger.setAttribute('data-vd-vehicle-trim', vehicleInfo.trim || '');
            trigger.setAttribute('data-vd-vehicle-price', vehicleInfo.price || '');
            trigger.setAttribute('data-vd-stock-number', vehicleInfo.stock || '');
            
            wrapper.appendChild(trigger);
            
            // Insert into DOM
            var target = insertionPoint.element;
            var position = insertionPoint.position;
            
            if (position === 'prepend') {
                target.insertBefore(wrapper, target.firstChild);
            } else if (position === 'before') {
                target.parentNode.insertBefore(wrapper, target);
            } else if (position === 'after') {
                target.parentNode.insertBefore(wrapper, target.nextSibling);
            } else {
                target.appendChild(wrapper);
            }
            
            // Apply CTA template
            self.applyCtaTemplate(trigger, settings);
            
            // Check unlock status
            self.checkUnlockStatus(vin, function(status) {
                if (status.unlocked) {
                    var btn = wrapper.querySelector('.vd-unlock-btn');
                    if (btn) {
                        btn.textContent = 'Price Unlocked ✓';
                        btn.style.backgroundColor = '#22c55e';
                        btn.disabled = true;
                    }
                    var callout = wrapper.querySelector('.vd-callout');
                    if (callout) {
                        callout.style.display = 'none';
                    }
                }
            });
            
            // Track injection
            self.autoInjection.injectedVins.add(vin);
            self.autoInjection.stats.injected++;
            
            // P1 Hardening: Mark CTA as injected for idempotency
            self.injectedCTAIds[ctaId] = true;
            
            self.log('[AUTO] Injected CTA for VIN: ' + vin + ' (' + source + ')');
            return true;  // Return true to indicate successful injection
        },
        
        setupAutoInjectionObserver: function() {
            var self = this;
            
            if (!('MutationObserver' in window)) {
                self.log('[OBSERVER] MutationObserver not supported');
                return;
            }
            
            // P1.1 FIX: Debounce settings
            var scanTimeout = null;
            var debounceDelay = 300;  // 300ms debounce
            var lastScanTime = 0;
            var minScanInterval = 400;  // Minimum 400ms between scans
            
            // P1.1 FIX: Vehicle card selectors to watch for
            var vehicleSelectors = [
                '[data-vd-vin]',
                '[data-vin]',
                '[data-vehicle-vin]',
                '[data-stock-vin]',
                '[data-vd-unlock]',
                '.vehicle-card',
                '.inventory-item',
                '.vehicle-listing',
                '.srp-listing',
                '.inventory-listing',
                '[class*="vehicle-card"]',
                '[class*="inventory-item"]'
            ];
            
            // Determine observation target: #root (SPA container) or body
            var observeTarget = document.getElementById('root') || document.body;
            var targetName = observeTarget.id ? '#' + observeTarget.id : 'body';
            
            self.autoInjection.observer = new MutationObserver(function(mutations) {
                var shouldScan = false;
                var matchedSelectors = [];
                var totalAddedNodes = 0;
                
                mutations.forEach(function(mutation) {
                    if (mutation.addedNodes.length > 0) {
                        for (var i = 0; i < mutation.addedNodes.length; i++) {
                            var node = mutation.addedNodes[i];
                            if (node.nodeType !== 1) continue;
                            
                            totalAddedNodes++;
                            
                            // Skip our own injected elements (prevent self-trigger loops)
                            if (node.classList && (
                                node.classList.contains('vd-auto-injected') ||
                                node.classList.contains('vd-cta') ||
                                node.classList.contains('vd-unlock-modal')
                            )) continue;
                            
                            if (node.closest && node.closest('.vd-auto-injected, .vd-cta, .vd-unlock-modal')) continue;
                            
                            // Check each selector
                            for (var j = 0; j < vehicleSelectors.length; j++) {
                                var selector = vehicleSelectors[j];
                                try {
                                    // Direct match
                                    if (node.matches && node.matches(selector)) {
                                        shouldScan = true;
                                        if (matchedSelectors.indexOf(selector) === -1) {
                                            matchedSelectors.push(selector);
                                        }
                                    }
                                    // Contains match
                                    if (!shouldScan && node.querySelector) {
                                        var contained = node.querySelector(selector);
                                        if (contained) {
                                            shouldScan = true;
                                            if (matchedSelectors.indexOf(selector) === -1) {
                                                matchedSelectors.push(selector + ' (contained)');
                                            }
                                        }
                                    }
                                } catch(e) {}
                            }
                            
                            // Also trigger if substantial content added (SPA mount)
                            if (!shouldScan && totalAddedNodes > 10) {
                                shouldScan = true;
                                matchedSelectors.push('bulk-content (' + totalAddedNodes + ' nodes)');
                            }
                        }
                    }
                });
                
                if (shouldScan) {
                    var now = Date.now();
                    var timeSinceLastScan = now - lastScanTime;
                    
                    // Log what triggered the observer
                    self.log('[OBSERVER] Triggered by: ' + matchedSelectors.join(', '));
                    self.log('[OBSERVER] autoInjection.enabled: ' + self.autoInjection.enabled);
                    
                    if (timeSinceLastScan < minScanInterval) {
                        self.log('[OBSERVER] Rate limiting - ' + timeSinceLastScan + 'ms since last scan');
                    }
                    
                    // P1.1 FIX: Re-enable auto-injection if settings allow
                    if (!self.autoInjection.enabled && 
                        self.autoInjection.settings &&
                        self.autoInjection.settings.enabled &&
                        self.autoInjection.settings.injection_mode === 'auto') {
                        self.autoInjection.enabled = true;
                        self.log('[OBSERVER] Auto-injection re-enabled');
                    }
                    
                    clearTimeout(scanTimeout);
                    scanTimeout = setTimeout(function() {
                        lastScanTime = Date.now();
                        
                        if (self.autoInjection.enabled) {
                            var result = self.runAutoInjectionScan();
                            
                            // Mark first successful mount
                            if (result && result.injected > 0) {
                                self.autoInjection.firstSuccessfulMount = true;
                                self.log('[OBSERVER] SUCCESS - CTAs mounted via observer');
                            }
                        } else {
                            self.log('[OBSERVER] Skipping scan - auto-injection not enabled');
                        }
                    }, debounceDelay);
                }
            });
            
            // Observe target with subtree
            self.autoInjection.observer.observe(observeTarget, {
                childList: true,
                subtree: true
            });
            
            self.log('[OBSERVER] Watching ' + targetName + ' (debounce: ' + debounceDelay + 'ms)');
        }
    };
    
    // Auto-init from script tag attributes
    var script = document.currentScript || document.querySelector('script[data-public-key]');
    if (script) {
        var publicKey = script.getAttribute('data-public-key');
        var offerId = script.getAttribute('data-offer-id');
        var debugMode = script.getAttribute('data-debug');
        var customApiUrl = script.getAttribute('data-api-url');
        var apiUrl = customApiUrl || script.src.replace('/api/embed.js', '').replace('/embed.js', '').split('?')[0];
        
        if (publicKey) {
            VD.init({ 
                publicKey: publicKey, 
                offerId: offerId, 
                apiUrl: apiUrl,
                debug: debugMode === 'true'
            });
        }
    }
    
    window.VerifiedDemand = VD;
})();
