import {
  PAYSWAP_PROVIDER_DEFINITION_LIMITS as limits,
  PAYSWAP_PROVIDER_PROFILES,
  type PayswapProviderDefinition,
  type PayswapProviderDefinitionOperation,
  type PayswapProviderProfile,
} from "@zcode/shared/payswap-provider-draft";
import { Input } from "@/components/ui/input.js";

export type BuilderText = (key: string) => string;

function initialRequest(profile: PayswapProviderProfile): PayswapProviderDefinitionOperation {
  return {
    profile: profile.id,
    operation: profile.operation,
    environment: "sandbox",
    inputFields: profile.inputs
      .filter((field) => field.material || field.name === "paymentReference")
      .map((field) => field.name),
    outputFields: profile.outputs.filter((field) => field.mandatory).map((field) => field.name),
  };
}

export function newDefinition(): PayswapProviderDefinition {
  return {
    schemaVersion: 1,
    publisher: "",
    providerId: ".",
    version: "1.0.0",
    requestedOperations: PAYSWAP_PROVIDER_PROFILES.filter(
      (item) => item.id === "payment-lookup-v1",
    ).map(initialRequest),
  };
}

interface FormProps {
  value: PayswapProviderDefinition;
  change: (value: PayswapProviderDefinition) => void;
  t: BuilderText;
}

export function AdapterDefinitionForm({ value, change, t }: FormProps) {
  const { publisher, providerId, version, requestedOperations } = value;
  const name = providerId.slice(publisher.length + 1);
  const identity = [
    [
      "publisher",
      publisher,
      "example-labs",
      (next: string) => ({ publisher: next, providerId: next + "." + name }),
    ],
    ["name", name, "example-pay", (next: string) => ({ providerId: publisher + "." + next })],
    ["version", version, "1.0.0", (next: string) => ({ version: next })],
  ] as const;

  function update(profile: PayswapProviderProfile, request?: PayswapProviderDefinitionOperation) {
    const enabled = requestedOperations.some((entry) => entry.profile === profile.id);
    const next = request
      ? enabled
        ? requestedOperations.map((entry) => (entry.profile === profile.id ? request : entry))
        : [...requestedOperations, request]
      : requestedOperations.filter((entry) => entry.profile !== profile.id);
    change({ ...value, requestedOperations: next });
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-3">
        {identity.map(([key, text, placeholder, apply]) => (
          <label key={key} className={key === "version" ? "min-w-20 flex-1" : "min-w-32 flex-[2]"}>
            <span className="mb-1 block font-medium">{t(key)}</span>
            <Input
              data-testid={"adapter-" + key}
              autoComplete="off"
              spellCheck={false}
              value={text}
              placeholder={placeholder}
              maxLength={key === "version" ? limits.maxVersionLength : limits.maxIdentifierLength}
              onChange={(event) => change({ ...value, ...apply(event.target.value) })}
            />
          </label>
        ))}
      </div>
      <p className="break-all text-ui-sm text-foreground-subtle">
        {publisher && name ? <code>{providerId}</code> : t("identityHint")}
      </p>
      <div>
        <h4 className="font-medium">{t("operations")}</h4>
        <p className="text-ui-sm text-foreground-subtle">{t("scope")}</p>
      </div>
      <div className="space-y-2">
        {PAYSWAP_PROVIDER_PROFILES.map((profile) => {
          const request = requestedOperations.find((entry) => entry.profile === profile.id);
          return (
            <div key={profile.id} className="rounded-lg border border-border">
              <label className="flex cursor-pointer flex-wrap items-center gap-2 p-3">
                <input
                  type="checkbox"
                  checked={!!request}
                  data-testid={"adapter-" + profile.id}
                  onChange={() => update(profile, request ? undefined : initialRequest(profile))}
                />
                <span className="font-medium">{t(profile.operation)}</span>
                <code className="ml-auto text-ui-sm text-foreground-subtle">{profile.id}</code>
              </label>
              {request && (
                <div className="grid gap-3 border-t border-border bg-surface p-3 sm:grid-cols-2">
                  {(["inputs", "outputs"] as const).map((side) => {
                    const key = side === "inputs" ? "inputFields" : "outputFields";
                    const fields = request[key];
                    return (
                      <fieldset key={side} className="min-w-0 space-y-1">
                        <legend className="mb-1 text-ui-sm font-medium text-foreground-subtle">
                          {t(side)}
                        </legend>
                        {profile[side].map((field) => {
                          const locked = !!(field.mandatory || field.material);
                          const selected = fields.includes(field.name);
                          return (
                            <label
                              key={field.name}
                              title={field.name}
                              className="flex items-center gap-2"
                            >
                              <input
                                type="checkbox"
                                disabled={locked}
                                checked={selected || locked}
                                data-testid={profile.id + "-" + field.name}
                                onChange={() =>
                                  update(profile, {
                                    ...request,
                                    [key]: selected
                                      ? fields.filter((item) => item !== field.name)
                                      : [...fields, field.name],
                                  })
                                }
                              />
                              <span>{t(field.name)}</span>
                              {locked && (
                                <span className="text-ui-sm text-foreground-subtle">
                                  {t(field.material && !selected ? "hostBound" : "required")}
                                </span>
                              )}
                            </label>
                          );
                        })}
                      </fieldset>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
