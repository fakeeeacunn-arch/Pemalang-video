export function AtmosphericBackdrop() {
  return (
    <div
      className="pointer-events-none absolute inset-0 overflow-hidden"
      style={{ contain: 'layout style paint' }}
      aria-hidden="true"
    >
      {/* Ultra-lightweight GPU-composited drifting atmospheric cloud layers (zero SVG blur passes) */}
      <div className="absolute inset-x-0 top-[8%] z-[12] opacity-85">
        <div className="animate-atm-cloud-a relative h-24 w-[340px] sm:h-28 sm:w-[460px]">
          <div
            className="absolute inset-0 rounded-full"
            style={{
              background:
                'radial-gradient(ellipse 50% 42% at 42% 52%, rgba(224,242,254,0.09) 0%, rgba(224,242,254,0.03) 55%, transparent 100%)',
            }}
          />
          <div
            className="absolute inset-0 rounded-full"
            style={{
              background:
                'radial-gradient(ellipse 38% 34% at 64% 44%, rgba(186,230,253,0.07) 0%, transparent 100%)',
            }}
          />
        </div>
      </div>

      <div className="absolute inset-x-0 top-[26%] z-[12] opacity-75">
        <div className="animate-atm-cloud-b relative h-28 w-[380px] sm:h-32 sm:w-[540px]">
          <div
            className="absolute inset-0 rounded-full"
            style={{
              background:
                'radial-gradient(ellipse 52% 40% at 48% 52%, rgba(186,230,253,0.075) 0%, rgba(186,230,253,0.025) 58%, transparent 100%)',
            }}
          />
          <div
            className="absolute inset-0 rounded-full"
            style={{
              background:
                'radial-gradient(ellipse 36% 30% at 68% 46%, rgba(224,242,254,0.055) 0%, transparent 100%)',
            }}
          />
        </div>
      </div>

      <div className="absolute inset-x-0 top-[44%] z-[12] opacity-65">
        <div className="animate-atm-cloud-c relative h-24 w-[300px] sm:h-28 sm:w-[420px]">
          <div
            className="absolute inset-0 rounded-full"
            style={{
              background:
                'radial-gradient(ellipse 48% 38% at 50% 50%, rgba(224,242,254,0.065) 0%, rgba(224,242,254,0.02) 55%, transparent 100%)',
            }}
          />
        </div>
      </div>

      {/* Layered gentle sea waves at the bottom edge of the map */}
      <div className="absolute inset-x-0 bottom-0 z-[12] h-36 overflow-hidden sm:h-44">
        <svg
          viewBox="0 0 1440 180"
          preserveAspectRatio="none"
          className="animate-bottom-wave-b absolute -bottom-2 -left-[6%] h-full w-[112%]"
        >
          <defs>
            <linearGradient id="bottomSeaWaveBack" x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.11" />
              <stop offset="55%" stopColor="#0c4a6e" stopOpacity="0.16" />
              <stop offset="100%" stopColor="#041118" stopOpacity="0.24" />
            </linearGradient>
          </defs>
          <path
            d="M0,78 C180,44 340,108 540,76 C740,44 910,104 1110,72 C1260,48 1360,72 1440,86 L1440,180 L0,180 Z"
            fill="url(#bottomSeaWaveBack)"
          />
          <path
            d="M0,78 C180,44 340,108 540,76 C740,44 910,104 1110,72 C1260,48 1360,72 1440,86"
            fill="none"
            stroke="rgba(186,230,253,0.18)"
            strokeWidth="1.2"
          />
        </svg>

        <svg
          viewBox="0 0 1440 180"
          preserveAspectRatio="none"
          className="animate-bottom-wave-a absolute -bottom-3 -left-[6%] h-full w-[112%]"
        >
          <defs>
            <linearGradient id="bottomSeaWaveFront" x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="#7dd3fc" stopOpacity="0.12" />
              <stop offset="48%" stopColor="#075985" stopOpacity="0.2" />
              <stop offset="100%" stopColor="#030b10" stopOpacity="0.32" />
            </linearGradient>
          </defs>
          <path
            d="M0,108 C210,136 390,74 610,106 C820,136 1010,78 1220,108 C1330,124 1395,112 1440,100 L1440,180 L0,180 Z"
            fill="url(#bottomSeaWaveFront)"
          />
          <path
            d="M0,108 C210,136 390,74 610,106 C820,136 1010,78 1220,108 C1330,124 1395,112 1440,100"
            fill="none"
            stroke="rgba(125,211,252,0.22)"
            strokeWidth="1.4"
          />
        </svg>
      </div>

      {/* Classic thin cartographic compass rose in the top-right corner */}
      <div className="absolute top-5 right-5 z-20 opacity-80 sm:top-7 sm:right-8">
        <svg viewBox="0 0 100 100" className="h-14 w-14 sm:h-18 sm:w-18">
          {/* Outer delicate compass rings */}
          <circle
            cx="50"
            cy="50"
            r="38"
            fill="none"
            stroke="rgba(186,230,253,0.22)"
            strokeWidth="0.9"
            strokeDasharray="2 3"
          />
          <circle
            cx="50"
            cy="50"
            r="27"
            fill="none"
            stroke="rgba(186,230,253,0.18)"
            strokeWidth="0.8"
          />

          {/* Ordinal subtle diagonal needles */}
          <polygon points="50,50 67,33 54,48" fill="rgba(186,230,253,0.25)" />
          <polygon points="50,50 67,67 48,54" fill="rgba(186,230,253,0.2)" />
          <polygon points="50,50 33,67 46,52" fill="rgba(186,230,253,0.25)" />
          <polygon points="50,50 33,33 52,46" fill="rgba(186,230,253,0.2)" />

          {/* Cardinal star points */}
          <polygon points="50,15 54.5,46 50,50 45.5,46" fill="rgba(255,210,63,0.88)" />
          <polygon points="50,85 54.5,54 50,50 45.5,54" fill="rgba(186,230,253,0.34)" />
          <polygon points="85,50 54,54.5 50,50 54,45.5" fill="rgba(186,230,253,0.34)" />
          <polygon points="15,50 46,54.5 50,50 46,45.5" fill="rgba(186,230,253,0.34)" />

          <circle cx="50" cy="50" r="2.6" fill="#071e29" stroke="#ffd23f" strokeWidth="1.2" />

          {/* Cardinal initials in Indonesian cartography (Utara, Timur, Selatan, Barat) */}
          <text
            x="50"
            y="10.5"
            textAnchor="middle"
            fontSize="8"
            fontWeight="700"
            fill="#ffd23f"
            letterSpacing="0.8"
          >
            U
          </text>
          <text
            x="92"
            y="52.5"
            textAnchor="middle"
            fontSize="7"
            fontWeight="600"
            fill="rgba(186,230,253,0.55)"
          >
            T
          </text>
          <text
            x="50"
            y="95"
            textAnchor="middle"
            fontSize="7"
            fontWeight="600"
            fill="rgba(186,230,253,0.55)"
          >
            S
          </text>
          <text
            x="8"
            y="52.5"
            textAnchor="middle"
            fontSize="7"
            fontWeight="600"
            fill="rgba(186,230,253,0.55)"
          >
            B
          </text>
        </svg>
      </div>
    </div>
  );
}
