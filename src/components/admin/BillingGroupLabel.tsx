interface BillingGroupLabelProps {
    name: string;
    description?: string | null;
    className?: string;
}

export function BillingGroupLabel({ name, description, className }: BillingGroupLabelProps) {
    const detail = description?.trim();

    return (
        <span className={className}>
            {name}
            {detail && detail !== name.trim() && <span className="block text-xs font-normal opacity-75">{detail}</span>}
        </span>
    );
}
