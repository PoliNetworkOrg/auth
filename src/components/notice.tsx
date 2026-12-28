import type { ReactNode } from "react";
import { LoginLayout } from "@/components/login-page";
import { Card, CardContent } from "@/components/ui/card";

/** A centred card with one message and what to do next, which goes in `Actions`. */
export function Notice({
  icon,
  title,
  children,
}: {
  icon: ReactNode;
  title: string;
  children: ReactNode;
}) {
  return (
    <LoginLayout wide>
      <Card>
        <CardContent className="flex flex-col items-center gap-4 px-6 py-10 text-center">
          <div className="flex size-14 items-center justify-center text-muted-foreground [&>svg]:size-6">
            {icon}
          </div>
          <h1 className="text-xl font-bold tracking-tight text-balance">{title}</h1>
          <div className="text-sm leading-6 text-muted-foreground">{children}</div>
        </CardContent>
      </Card>
    </LoginLayout>
  );
}

export function Actions({ children }: { children: ReactNode }) {
  return <div className="mt-6 grid gap-3">{children}</div>;
}
