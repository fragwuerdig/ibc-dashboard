import React, { useState } from 'react';

type InfoTooltipProps = {
    info: React.ReactNode;
    size?: number;
};

const InfoTooltip: React.FC<InfoTooltipProps> = ({ info, size = 18 }) => {
    const [visible, setVisible] = useState(false);

    return (
        <span
            style={{ position: 'relative', display: 'inline-block' }}
            onMouseEnter={() => setVisible(true)}
            onMouseLeave={() => setVisible(false)}
            tabIndex={0}
            aria-label="Show info"
        >
            <svg
                width={size}
                height={size}
                viewBox="0 0 24 24"
                fill="none"
                style={{ cursor: 'pointer', verticalAlign: 'middle' }}
                aria-hidden="true"
            >
                <circle cx="12" cy="12" r="12" fill="var(--foreground-500)" />
                <text
                    x="12"
                    y="16"
                    textAnchor="middle"
                    fontSize="14"
                    fill="#fff"
                    fontFamily="Arial, sans-serif"
                    fontWeight="light"
                >
                    i
                </text>
            </svg>
            {visible && (
                <div
                    style={{
                        position: 'absolute',
                        top: '120%',
                        left: '50%',
                        transform: 'translateX(-50%)',
                        background: 'var(--background)',
                        color: 'var(--foreground)',
                        padding: '8px 12px',
                        borderRadius: '4px',
                        boxShadow: '0 2px 8px rgba(0,0,0,0.15)',
                        zIndex: 100,
                        minWidth: '120px',
                        maxWidth: '200px',
                        width: 'max-content',
                        fontSize: '14px',
                        whiteSpace: 'pre-line',
                        fontWeight: 'lighter',
                    }}
                >
                    {info}
                </div>
            )}
        </span>
    );
};

export default InfoTooltip;