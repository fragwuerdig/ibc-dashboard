import React from "react";

const spinnerSize = 48; // px
const spinnerStroke = 6; // px

interface LoadingAnimateProps {
    className?: string;
}

const LoadingAnimate: React.FC<LoadingAnimateProps> = ({ className }) => (
    <div
        className={className}
        style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: "100%",
            height: "100%",
        }}
    >
        <svg
            width={spinnerSize}
            height={spinnerSize}
            viewBox={`0 0 ${spinnerSize} ${spinnerSize}`}
            style={{
                display: "block",
                animation: "spin 1s linear infinite",
            }}
        >
            <circle
                cx={spinnerSize / 2}
                cy={spinnerSize / 2}
                r={(spinnerSize - spinnerStroke) / 2}
                fill="none"
                stroke="currentColor"
                strokeWidth={spinnerStroke}
                strokeDasharray="60 100"
                strokeLinecap="round"
            />
            <style>
                {`
                    @keyframes spin {
                        100% { transform: rotate(360deg); }
                    }
                `}
            </style>
        </svg>
    </div>
);

export default LoadingAnimate;