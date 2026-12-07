interface BillingGroupLabelProps {
    name: string;
    description?: string | null;
    className?: string;
}

export function BillingGroupLabel({ name, description, className }: BillingGroupLabelProps) {
    const detail = description?.trim();

    return (
        <span className={className}>
            <span className="block font-medium">{name}</span>
            {detail && detail !== name.trim() && (
                <span className="block text-xs font-normal text-current opacity-65">{detail}</span>
            )}
        </span>
    );
}
