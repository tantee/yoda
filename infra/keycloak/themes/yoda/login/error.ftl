<#import "template.ftl" as layout>
<#-- Errors (base error.ftl): Keycloak's message, the trace id for IT when there is one, a way back. Never the fun
     touches (fun stays false). -->
<@layout.registrationLayout displayMessage=false icon="error"; section>
    <#if section = "header">
        ${msg("yodaErrorTitle")}
    <#elseif section = "form">
        <div id="kc-error-message">
            <p class="yoda-lead">${kcSanitize(message.summary)?no_esc}</p>
            <#if traceId??>
                <p class="yoda-muted" id="traceId">${msg("traceIdSupportMessage", traceId)}</p>
            </#if>
            <p class="yoda-muted">${msg("yodaErrorHelp")}</p>
            <#if !skipLink?? && client?? && client.baseUrl?has_content>
                <div id="kc-form-buttons" class="yoda-stack">
                    <a id="backToApplication" class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!}" href="${client.baseUrl}">${msg("backToApplication")}</a>
                </div>
            </#if>
        </div>
    </#if>
</@layout.registrationLayout>
