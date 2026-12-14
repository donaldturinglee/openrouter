import {forwardRef, type AnchorHTMLAttributes} from 'react';
import {Link, useInRouterContext} from 'react-router';

/** Props accepted by `AppLink`. */
export interface AppLinkProps extends Omit<
  AnchorHTMLAttributes<HTMLAnchorElement>,
  'href'
> {
  to: string;
}

/**
 * Router-aware link component that renders `react-router`'s `<Link>` inside a router
 * and gracefully falls back to a native `<a href>` in standalone component unit tests.
 */
export const AppLink = forwardRef<HTMLAnchorElement, AppLinkProps>(
  function AppLink({to, children, ...rest}, ref) {
    const inRouter = useInRouterContext();
    if (inRouter) {
      return (
        <Link ref={ref} to={to} {...rest}>
          {children}
        </Link>
      );
    }
    return (
      <a ref={ref} href={to} {...rest}>
        {children}
      </a>
    );
  },
);
