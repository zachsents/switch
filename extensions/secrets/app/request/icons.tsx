// The page's icons, from Nucleo's UI Outline Duo 18 set (as the vault's apps draw them), copied in as
// the few paths it uses so the page carries no icon package. Decorative: each is aria-hidden, and
// the control it's on has its own name.
import type { ReactNode } from "react"

const Duo = ({ children, size = 18 }: { children: ReactNode; size?: number }) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width={size}
    height={size}
    viewBox="0 0 18 18"
    aria-hidden="true"
    className="block flex-none"
  >
    {children}
  </svg>
)

const line = {
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  fill: "none",
} as const

export const Eye = () => (
  <Duo>
    <path
      opacity="0.3"
      d="M15.9557 7.88669C15.0087 6.21479 12.7943 3.25 9 3.25C5.2057 3.25 2.9913 6.21479 2.0443 7.88669C1.6519 8.57929 1.6519 9.42041 2.0443 10.1133C2.9913 11.7849 5.2056 14.75 9 14.75C12.7944 14.75 15.0088 11.7849 15.9557 10.1133C16.348 9.42041 16.348 8.57939 15.9557 7.88669ZM9 11.75C7.4813 11.75 6.25 10.5188 6.25 9C6.25 7.4812 7.4813 6.25 9 6.25C10.5187 6.25 11.75 7.4812 11.75 9C11.75 10.5188 10.5188 11.75 9 11.75Z"
      fill="currentColor"
    />
    <path
      d="M9 11.75C10.5188 11.75 11.75 10.5188 11.75 9C11.75 7.48122 10.5188 6.25 9 6.25C7.48122 6.25 6.25 7.48122 6.25 9C6.25 10.5188 7.48122 11.75 9 11.75Z"
      {...line}
    />
    <path
      d="M15.9557 7.88669C16.3481 8.57939 16.3481 9.42049 15.9557 10.1132C15.0087 11.7849 12.7944 14.4999 9 14.4999C5.2056 14.4999 2.9912 11.7849 2.0443 10.1132C1.6519 9.42049 1.6519 8.57939 2.0443 7.88669C2.9913 6.21499 5.2056 3.5 9 3.5C12.7944 3.5 15.0088 6.21499 15.9557 7.88669Z"
      {...line}
    />
  </Duo>
)

export const EyeSlash = () => (
  <Duo>
    <path
      opacity="0.3"
      d="M4.72911 13.271L7.07473 10.9253C6.57533 10.4292 6.25013 9.7598 6.25013 9C6.25013 7.4812 7.48143 6.25 9.00013 6.25C9.75983 6.25 10.438 6.56641 10.9352 7.06491L13.2712 4.729C12.1623 3.8843 10.7515 3.25 9.00013 3.25C5.20573 3.25 2.99142 6.21479 2.04442 7.88669C1.65202 8.57929 1.65202 9.42041 2.04442 10.1133C2.55432 11.0134 3.43551 12.2857 4.72911 13.271Z"
      fill="currentColor"
    />
    <path
      opacity="0.3"
      d="M14.787 6.39471L7.25757 13.9241C7.92387 14.1509 8.19437 14.75 9.00017 14.75C12.7946 14.75 15.009 11.7849 15.9559 10.1133C16.3482 9.42041 16.3482 8.57939 15.9559 7.88669C15.6957 7.42719 15.2451 6.96111 14.787 6.39471Z"
      fill="currentColor"
    />
    <path
      d="M7.0555 10.9446C6.5578 10.4469 6.25 9.7594 6.25 9C6.25 7.4812 7.4812 6.25 9 6.25C9.7594 6.25 10.4469 6.55779 10.9445 7.05539"
      {...line}
    />
    <path d="M2 16L16 2" {...line} />
    <path
      d="M4.80767 13.1923C3.46867 12.267 2.56488 11.0325 2.04418 10.1133C1.65178 9.42061 1.65178 8.57951 2.04418 7.88681C2.99118 6.21511 5.20547 3.50009 8.99987 3.50009C10.708 3.50009 12.0959 4.0503 13.1921 4.8078"
      {...line}
    />
    <path
      d="M15.327 6.9151C15.578 7.2579 15.7869 7.58889 15.9556 7.88669C16.348 8.57939 16.348 9.42049 15.9556 10.1132C15.0086 11.7849 12.7943 14.4999 8.99994 14.4999C8.59234 14.4999 8.20304 14.4686 7.83154 14.4106"
      {...line}
    />
  </Duo>
)

const CIRCLE =
  "M9 16.25C13.0041 16.25 16.25 13.0041 16.25 9C16.25 4.99594 13.0041 1.75 9 1.75C4.99594 1.75 1.75 4.99594 1.75 9C1.75 13.0041 4.99594 16.25 9 16.25Z"

export const CircleCheck = ({ size = 18 }: { size?: number }) => (
  <Duo size={size}>
    <path d={CIRCLE} fill="currentColor" fillOpacity="0.3" />
    <path d={CIRCLE} {...line} />
    <path d="M5.75 9.25L8 11.75L12.25 6.25" {...line} />
  </Duo>
)

export const Clock = () => (
  <Duo>
    <path d={CIRCLE} fill="currentColor" fillOpacity="0.3" />
    <path d={CIRCLE} {...line} />
    <path d="M9 4.75V9L12.25 11.25" {...line} />
  </Duo>
)

const LOCK_BODY =
  "M12.75 8.25H5.25C4.14543 8.25 3.25 9.14543 3.25 10.25V14.25C3.25 15.3546 4.14543 16.25 5.25 16.25H12.75C13.8546 16.25 14.75 15.3546 14.75 14.25V10.25C14.75 9.14543 13.8546 8.25 12.75 8.25Z"

export const Lock = () => (
  <Duo>
    <path d={LOCK_BODY} fill="currentColor" fillOpacity="0.3" />
    <path
      d="M5.75 8.25V5C5.75 3.205 7.205 1.75 9 1.75C10.795 1.75 12.25 3.205 12.25 5V8.25"
      {...line}
    />
    <path d="M9 11.75V12.75" {...line} />
    <path d={LOCK_BODY} {...line} />
  </Duo>
)

export const ArrowUpRight = ({ size = 18 }: { size?: number }) => (
  <Duo size={size}>
    <path d="M14.25 3.75L3.75 14.25" {...line} />
    <path d="M8.23999 3.75H14.25V9.76" {...line} />
  </Duo>
)

const TRIANGLE =
  "M7.63796 3.48996L2.21295 12.89C1.60795 13.9399 2.36395 15.25 3.57495 15.25H14.425C15.636 15.25 16.392 13.9399 15.787 12.89L10.362 3.48996C9.75696 2.44996 8.24296 2.44996 7.63796 3.48996Z"

export const TriangleWarning = () => (
  <Duo>
    <path d={TRIANGLE} fill="currentColor" fillOpacity="0.3" />
    <path d={TRIANGLE} {...line} />
    <path d="M9 6.75V9.75" {...line} />
    <path
      d="M9 13.5C8.448 13.5 8 13.05 8 12.5C8 11.95 8.448 11.5 9 11.5C9.552 11.5 10 11.9501 10 12.5C10 13.0499 9.552 13.5 9 13.5Z"
      fill="currentColor"
    />
  </Duo>
)

export const CircleDashed = ({ size = 18 }: { size?: number }) => (
  <Duo size={size}>
    <path d={CIRCLE} fill="currentColor" fillOpacity="0.3" />
    <path d="M4.987 2.96099C5.765 2.44299 6.649 2.07099 7.599 1.88599" {...line} />
    <path d="M1.879 7.631C2.064 6.663 2.441 5.764 2.97 4.974" {...line} />
    <path d="M4.987 15.039C5.765 15.557 6.649 15.929 7.599 16.114" {...line} />
    <path d="M1.879 10.369C2.064 11.337 2.441 12.236 2.97 13.026" {...line} />
    <path d="M10.401 1.88599C11.351 2.07099 12.235 2.44299 13.013 2.96099" {...line} />
    <path d="M15.03 4.974C15.559 5.764 15.936 6.663 16.121 7.631" {...line} />
    <path d="M10.401 16.114C11.351 15.929 12.235 15.557 13.013 15.039" {...line} />
    <path d="M15.03 13.026C15.559 12.236 15.936 11.337 16.121 10.369" {...line} />
  </Duo>
)

const COPY_FRONT =
  "M7.25 12.25H13.75C14.8546 12.25 15.75 11.355 15.75 10.25V4.75C15.75 3.645 14.8546 2.75 13.75 2.75H7.25C6.1454 2.75 5.25 3.645 5.25 4.75V10.25C5.25 11.355 6.1454 12.25 7.25 12.25Z"

export const Copy = ({ size = 16 }: { size?: number }) => (
  <Duo size={size}>
    <path d="M2.25 6.75V13.25C2.25 14.355 3.145 15.25 4.25 15.25H11.75" {...line} />
    <path opacity="0.3" d={COPY_FRONT} fill="currentColor" />
    <path d={COPY_FRONT} {...line} />
  </Duo>
)
